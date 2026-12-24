import { describe, it, expect, vi, beforeEach } from 'vitest'

const invoke = vi.fn()
const listeners: ((e: { payload: unknown }) => void)[] = []
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...a: unknown[]) => invoke(...a) }))
vi.mock('@tauri-apps/api/event', () => ({
  listen: (_: string, cb: (e: { payload: unknown }) => void) => {
    listeners.push(cb)
    return Promise.resolve(() => {})
  },
}))
const hosts: Record<string, string> = {}
const runtimes = {
  ollama: { running: true },
  lmstudio: { running: true },
  splash: { running: false },
}
const setRuntimeBaseUrl = vi.fn()
const trackSplashStart = vi.fn(async () => {})
vi.mock('@/hooks/useLocalRuntimes', () => ({
  runtimeHost: (id: string) => hosts[id] ?? 'http://127.0.0.1:8000',
  setRuntimeBaseUrl: (...a: unknown[]) => setRuntimeBaseUrl(...a),
  useLocalRuntimes: {
    getState: () => ({
      // Splash answers once started, the way the real probe would.
      refresh: vi.fn(async () => {}),
      runtimes,
      trackSplashStart: (...a: unknown[]) => trackSplashStart(...(a as [])),
    }),
  },
}))
vi.mock('@/hooks/useModelProvider', () => ({
  useModelProvider: {
    getState: () => ({
      getProviderByName: (id: string) =>
        id === 'splash' ? { base_url: `${hosts.splash ?? 'http://127.0.0.1:8000'}/v1` } : undefined,
    }),
  },
}))

import {
  percentFromLine,
  RuntimeStillRunningError,
  SplashAlreadyServingError,
  useLocalTools,
} from '../useLocalTools'

const emit = (payload: unknown) => listeners.forEach((cb) => cb({ payload }))

beforeEach(() => {
  invoke.mockReset()
  useLocalTools.setState({ tools: {}, installs: {}, detectedAt: null, detecting: false })
})

describe('percentFromLine', () => {
  it('reads curl and pip style progress', () => {
    expect(percentFromLine('######        42.5%')).toBe(42.5)
    expect(percentFromLine('Downloading 100 %')).toBe(100)
    expect(percentFromLine('Installing hf')).toBeNull()
  })
})

describe('useLocalTools', () => {
  describe('serveSplash', () => {
    beforeEach(() => {
      setRuntimeBaseUrl.mockReset()
      trackSplashStart.mockClear()
      runtimes.splash.running = false
      delete hosts.splash
    })
    // find_free_local_port answers `free`; the serve itself succeeds and
    // Splash then answers on its address.
    const ports = (free: number) =>
      invoke.mockImplementation(async (cmd: string) => {
        if (cmd === 'find_free_local_port') return free
        if (cmd === 'serve_splash_model') runtimes.splash.running = true
        return undefined
      })

    it("serves on the port of Jane's Splash Base URL when it is free", async () => {
      hosts.splash = 'http://127.0.0.1:8001'
      ports(8001)
      const result = await useLocalTools.getState().serveSplash('org/model')
      expect(invoke).toHaveBeenCalledWith('find_free_local_port', { preferred: 8001 })
      expect(invoke).toHaveBeenCalledWith('serve_splash_model', { model: 'org/model', port: 8001, modelDir: null, mmprojPath: null })
      expect(result).toEqual({ port: 8001, movedFrom: undefined })
      expect(setRuntimeBaseUrl).not.toHaveBeenCalled()
    })

    it('follows a start that downloads with a progress job, without waiting for it', async () => {
      ports(8001)
      trackSplashStart.mockImplementationOnce(() => new Promise(() => {}))
      await useLocalTools
        .getState()
        .serveSplash('org/Big-GGUF:Q4_K_M', { label: 'Big Q4_K_M', totalBytes: 2e10 })
      expect(trackSplashStart).toHaveBeenCalledWith({
        model: 'org/Big-GGUF:Q4_K_M',
        label: 'Big Q4_K_M',
        port: 8001,
        repoId: 'org/Big-GGUF',
        totalBytes: 2e10,
      })
    })

    it('moves to a free port, and Jane\'s address with it, when another app holds 8000', async () => {
      ports(8003)
      const onPortMoved = vi.fn()
      const result = await useLocalTools.getState().serveSplash('org/model', { onPortMoved })
      expect(onPortMoved).toHaveBeenCalledWith(8000, 8003)
      expect(setRuntimeBaseUrl).toHaveBeenCalledWith('splash', 'http://127.0.0.1:8003/v1')
      expect(invoke).toHaveBeenCalledWith('serve_splash_model', { model: 'org/model', port: 8003, modelDir: null, mmprojPath: null })
      expect(result).toEqual({ port: 8003, movedFrom: 8000 })
    })

    it('reports the move even when Splash then fails to start', async () => {
      invoke.mockImplementation(async (cmd: string) => {
        if (cmd === 'find_free_local_port') return 8001
        if (cmd === 'serve_splash_model') throw new Error('unknown model')
        return undefined
      })
      const onPortMoved = vi.fn()
      await expect(
        useLocalTools.getState().serveSplash('org/missing', { onPortMoved })
      ).rejects.toThrow('unknown model')
      expect(onPortMoved).toHaveBeenCalledWith(8000, 8001)
      expect(setRuntimeBaseUrl).toHaveBeenCalledWith('splash', 'http://127.0.0.1:8001/v1')
    })

    it('does not start a second Splash beside one already serving', async () => {
      runtimes.splash.running = true
      ports(8001)
      await expect(useLocalTools.getState().serveSplash('org/model')).rejects.toBeInstanceOf(
        SplashAlreadyServingError
      )
      expect(invoke).not.toHaveBeenCalledWith('serve_splash_model', expect.anything())
      expect(setRuntimeBaseUrl).not.toHaveBeenCalled()
    })

    it('serves a model already on this machine in place', async () => {
      ports(8000)
      await useLocalTools.getState().serveSplash('acme/M-GGUF', {
        modelDir: '/models/M-Q4_K_M.gguf',
        mmprojPath: '/models/mmproj-BF16.gguf',
      })
      expect(invoke).toHaveBeenCalledWith('serve_splash_model', {
        model: 'acme/M-GGUF',
        port: 8000,
        modelDir: '/models/M-Q4_K_M.gguf',
        mmprojPath: '/models/mmproj-BF16.gguf',
      })
    })

    it('uses an explicit port as given', async () => {
      ports(9999)
      await useLocalTools.getState().serveSplash('org/model', { port: 9001 })
      expect(invoke).not.toHaveBeenCalledWith('find_free_local_port', expect.anything())
      expect(invoke).toHaveBeenCalledWith('serve_splash_model', { model: 'org/model', port: 9001, modelDir: null, mmprojPath: null })
    })
  })

  it('maps detection results by tool id', async () => {
    invoke.mockResolvedValueOnce([
      { id: 'ollama', installed: true, path: '/usr/local/bin/ollama', version: '0.12.3', can_install: true, managed: false },
      { id: 'hf', installed: false, path: null, version: null, can_install: true, managed: false },
    ])
    await useLocalTools.getState().detect()
    const { tools } = useLocalTools.getState()
    expect(tools.ollama?.version).toBe('0.12.3')
    expect(tools.hf?.installed).toBe(false)
  })

  it('streams installer output, collapsing progress redraws', async () => {
    let finish!: () => void
    invoke.mockImplementation((cmd: string) =>
      cmd === 'install_local_tool'
        ? new Promise<void>((r) => (finish = r))
        : Promise.resolve([{ id: 'hf', installed: true, path: '/x/hf', version: '1.2.0', can_install: true, managed: false }])
    )
    const done = useLocalTools.getState().install('hf')
    await Promise.resolve()
    await Promise.resolve()
    emit({ id: 'hf', line: 'Resolved 12 packages' })
    emit({ id: 'hf', line: '##   10.0%' })
    emit({ id: 'hf', line: '###### 60.0%' })
    const job = useLocalTools.getState().installs.hf!
    expect(job.state).toBe('installing')
    expect(job.log).toEqual(['Resolved 12 packages', '###### 60.0%'])
    expect(job.percent).toBe(60)
    finish()
    await done
    expect(useLocalTools.getState().installs.hf?.state).toBe('done')
    expect(useLocalTools.getState().tools.hf?.installed).toBe(true)
  })

  it('fails a stop when the runtime still answers afterwards', async () => {
    vi.useFakeTimers()
    try {
      invoke.mockResolvedValue(undefined)
      const stopping = useLocalTools.getState().stop('ollama')
      const outcome = expect(stopping).rejects.toBeInstanceOf(RuntimeStillRunningError)
      await vi.advanceTimersByTimeAsync(11_000)
      await outcome
      expect(invoke).toHaveBeenCalledWith('stop_local_tool', { tool: 'ollama' })
    } finally {
      vi.useRealTimers()
    }
  })

  it("rejects a Splash install that did not leave Jane's own copy", async () => {
    invoke.mockImplementation((cmd: string) =>
      cmd === 'install_local_tool'
        ? Promise.resolve()
        : Promise.resolve([
            { id: 'splash', installed: true, path: '/opt/homebrew/bin/splash', version: '1.7.8', can_install: true, managed: false },
          ])
    )
    await useLocalTools.getState().install('splash')
    const job = useLocalTools.getState().installs.splash!
    expect(job.state).toBe('error')
    expect(job.error).toMatch(/Splash it installed was not found/)
  })

  it('accepts a Splash install once the pinned build is found, without waiting for a server', async () => {
    invoke.mockImplementation((cmd: string) =>
      cmd === 'install_local_tool'
        ? Promise.resolve()
        : Promise.resolve([
            { id: 'splash', installed: true, path: '/Users/u/.jane/splash/splash', version: '1.7.7', can_install: true, managed: true },
          ])
    )
    await useLocalTools.getState().install('splash')
    expect(useLocalTools.getState().installs.splash?.state).toBe('done')
  })

  it('keeps the installer error for the user', async () => {
    invoke.mockRejectedValueOnce('The installer exited with code 1: curl: (6) Could not resolve host')
    await useLocalTools.getState().install('lmstudio')
    const job = useLocalTools.getState().installs.lmstudio!
    expect(job.state).toBe('error')
    expect(job.error).toMatch(/resolve host/)
  })
})
