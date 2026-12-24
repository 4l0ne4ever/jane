import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const { invoke, toast } = vi.hoisted(() => ({
  invoke: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), loading: vi.fn(), dismiss: vi.fn() },
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...a: unknown[]) => invoke(...a) }))
vi.mock('sonner', () => ({ toast }))
vi.mock('@/i18n/setup', () => ({
  default: { t: (key: string, o?: Record<string, unknown>) => (o ? `${key} ${JSON.stringify(o)}` : key) },
}))
vi.mock('@/hooks/useModelProvider', () => ({
  useModelProvider: {
    getState: () => ({ getProviderByName: () => undefined, updateProvider: vi.fn() }),
  },
}))
const probe = vi.hoisted(() => ({ splashUp: false }))
vi.mock('@/lib/localRuntimes', async (orig) => ({
  ...(await orig<typeof import('@/lib/localRuntimes')>()),
  probeRuntime: vi.fn(async () => ({ running: probe.splashUp, models: [] })),
}))

import {
  splashJobKey,
  splashProgress,
  useLocalRuntimes,
  type SplashStartStatus,
} from '../useLocalRuntimes'

const status = (s: Partial<SplashStartStatus>): SplashStartStatus => ({
  phase: 'starting',
  alive: true,
  failure: null,
  warmup: null,
  cachedBytes: 0,
  ...s,
})

describe('splashProgress', () => {
  it('counts the download against the size of the weights', () => {
    expect(splashProgress(status({}), 5e9, 2e10)).toEqual({
      status: 'splash.downloading',
      completedBytes: 5e9,
      totalBytes: 2e10,
    })
    expect(splashProgress(status({}), 0, 2e10).status).toBe('splash.starting')
    // Never past the whole: other files of the repository may come along.
    expect(splashProgress(status({}), 3e10, 2e10).completedBytes).toBe(2e10)
  })

  it('names the load and counts the warm-up steps', () => {
    expect(splashProgress(status({ phase: 'loading' }), 2e10, 2e10)).toEqual({
      status: 'splash.loading',
      completedBytes: 0,
      totalBytes: 0,
    })
    expect(splashProgress(status({ phase: 'warming', warmup: [2, 5] }), 0, 1)).toEqual({
      status: 'splash.warming',
      completedBytes: 2,
      totalBytes: 5,
    })
    expect(splashProgress(status({ phase: 'recovering' }), 0, 1).status).toBe('splash.recovering')
  })
})

describe('trackSplashStart', () => {
  const key = splashJobKey('org/Big-GGUF:Q4')
  const request = { model: 'org/Big-GGUF:Q4', label: 'Big Q4', port: 8001, repoId: 'org/Big-GGUF', totalBytes: 1000 }
  let records: SplashStartStatus[]

  beforeEach(() => {
    vi.useFakeTimers()
    probe.splashUp = false
    invoke.mockReset()
    Object.values(toast).forEach((f) => f.mockReset())
    useLocalRuntimes.setState({ jobs: {} })
    records = []
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'splash_start_status') return records.length > 1 ? records.shift() : records[0]
      return undefined
    })
  })
  afterEach(() => vi.useRealTimers())

  it('follows the download from what the cache held, then finishes once Splash serves', async () => {
    records = [
      status({ cachedBytes: 200 }), // before: another quantization
      status({ cachedBytes: 200 }),
      status({ cachedBytes: 700 }),
      status({ phase: 'loading', cachedBytes: 1200 }),
    ]
    const done = useLocalRuntimes.getState().trackSplashStart(request)
    await vi.advanceTimersByTimeAsync(0)
    expect(useLocalRuntimes.getState().jobs[key].progress?.status).toBe('splash.starting')
    await vi.advanceTimersByTimeAsync(2000)
    expect(useLocalRuntimes.getState().jobs[key].progress).toMatchObject({
      status: 'splash.downloading',
      completedBytes: 500,
      totalBytes: 1000,
    })
    expect(toast.loading).toHaveBeenLastCalledWith(
      'Big Q4: jane:runtimes.splash.downloading 50%',
      expect.objectContaining({ id: key })
    )
    await vi.advanceTimersByTimeAsync(2000)
    expect(useLocalRuntimes.getState().jobs[key].progress?.status).toBe('splash.loading')
    probe.splashUp = true
    await vi.advanceTimersByTimeAsync(2000)
    await done
    expect(useLocalRuntimes.getState().jobs[key].state).toBe('done')
    expect(toast.success).toHaveBeenCalled()
  })

  it('reports the failure Splash records', async () => {
    records = [status({}), status({ phase: 'failed', alive: false, failure: 'download failed' })]
    await useLocalRuntimes.getState().trackSplashStart(request)
    const job = useLocalRuntimes.getState().jobs[key]
    expect(job.state).toBe('error')
    expect(job.error).toBe('download failed')
    expect(toast.error).toHaveBeenCalled()
  })

  it('reports a start whose process ended before it served', async () => {
    records = [status({}), status({}), status({ alive: false })]
    const done = useLocalRuntimes.getState().trackSplashStart(request)
    await vi.advanceTimersByTimeAsync(2000)
    await done
    expect(useLocalRuntimes.getState().jobs[key]).toMatchObject({
      state: 'error',
      error: 'jane:runtimes.splashStopped',
    })
  })

  it('stops Splash when the job is cancelled', async () => {
    records = [status({})]
    const done = useLocalRuntimes.getState().trackSplashStart(request)
    await vi.advanceTimersByTimeAsync(0)
    useLocalRuntimes.getState().cancelDownload(key)
    await vi.advanceTimersByTimeAsync(2000)
    await done
    expect(invoke).toHaveBeenCalledWith('stop_local_tool', { tool: 'splash' })
    expect(useLocalRuntimes.getState().jobs[key].state).toBe('cancelled')
  })
})
