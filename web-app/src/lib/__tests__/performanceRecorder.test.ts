import { beforeEach, describe, expect, it, vi } from 'vitest'

const recordObservation = vi.fn()
vi.mock('@/hooks/useDeviceProfile', () => ({
  useDeviceProfile: { getState: () => ({ recordObservation }) },
}))
vi.mock('@/hooks/usePerformanceLog', () => ({
  usePerformanceLog: { getState: () => ({ record: vi.fn() }) },
}))
vi.mock('@/hooks/useHardware', () => ({
  useHardware: { getState: () => ({ hardwareData: { cpu: { name: 'Apple M4' } } }) },
}))
const runtimeModelBytes = vi.fn()
vi.mock('@/hooks/useLocalRuntimes', () => ({
  runtimeModelBytes: (...args: unknown[]) => runtimeModelBytes(...args),
}))

import { recordGeneration } from '../performanceRecorder'

const meta = { tokenSpeed: { tokenSpeed: 61, tokenCount: 500, durationMs: 8000 } }
const flush = () => new Promise((r) => setTimeout(r, 0))

beforeEach(() => {
  recordObservation.mockReset()
  runtimeModelBytes.mockReset()
})

describe('recordGeneration', () => {
  it("learns Splash's speed on Jane's own files, whose size Splash does not report", async () => {
    runtimeModelBytes.mockReturnValue(null)
    const resolve = vi.fn().mockResolvedValue(14_968_550_400)
    recordGeneration('splash', 'jane/Qwen3.6-35B-A3B-UD-IQ3_XXS', meta, resolve)
    await flush()
    expect(resolve).toHaveBeenCalledWith('jane/Qwen3.6-35B-A3B-UD-IQ3_XXS')
    expect(recordObservation).toHaveBeenCalledWith(
      expect.anything(),
      14_968_550_400,
      61,
      'splash',
      'jane/Qwen3.6-35B-A3B-UD-IQ3_XXS'
    )
  })

  it('prefers the size the runtime reports', async () => {
    runtimeModelBytes.mockReturnValue(5e9)
    const resolve = vi.fn()
    recordGeneration('ollama', 'qwen3:30b-a3b', meta, resolve)
    await flush()
    expect(resolve).not.toHaveBeenCalled()
    expect(recordObservation).toHaveBeenCalledWith(
      expect.anything(),
      5e9,
      61,
      'ollama',
      'qwen3:30b-a3b'
    )
  })

  it('skips short replies, which measure warm-up rather than decoding', async () => {
    recordGeneration('llamacpp', 'm', { tokenSpeed: { tokenSpeed: 40, tokenCount: 5 } }, vi.fn())
    await flush()
    expect(recordObservation).not.toHaveBeenCalled()
  })
})
