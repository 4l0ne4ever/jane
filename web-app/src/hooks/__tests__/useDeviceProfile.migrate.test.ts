import { beforeEach, describe, expect, it, vi } from 'vitest'
import { localStorageKey } from '@/constants/localStorage'

describe('useDeviceProfile persisted state', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.resetModules()
  })

  it('drops calibration learned against the whole-model prediction, keeps the benchmark', async () => {
    localStorage.setItem(
      localStorageKey.deviceProfile,
      JSON.stringify({
        state: {
          cpuBenchmarkGbps: 65,
          gpuBenchmarkGbps: 85,
          benchmarkedAt: 1,
          benchmarkedOn: 'Apple M4|24576',
          calibration: 3,
          calibrationSamples: 9,
          engineCalibrations: { splash: { factor: 3, samples: 9 } },
        },
        version: 0,
      })
    )
    const { useDeviceProfile } = await import('@/hooks/useDeviceProfile')
    await useDeviceProfile.persist.rehydrate()
    const s = useDeviceProfile.getState()
    expect(s.gpuBenchmarkGbps).toBe(85)
    expect(s.benchmarkedOn).toBe('Apple M4|24576')
    expect(s.calibration).toBe(1)
    expect(s.calibrationSamples).toBe(0)
    expect(s.engineCalibrations).toEqual({})
  })

  it('keeps calibration already learned against the current prediction', async () => {
    localStorage.setItem(
      localStorageKey.deviceProfile,
      JSON.stringify({
        state: { calibration: 1.1, calibrationSamples: 4, engineCalibrations: { mlx: { factor: 1.2, samples: 2 } } },
        version: 1,
      })
    )
    const { useDeviceProfile } = await import('@/hooks/useDeviceProfile')
    await useDeviceProfile.persist.rehydrate()
    expect(useDeviceProfile.getState().engineCalibrations).toEqual({ mlx: { factor: 1.2, samples: 2 } })
  })
})
