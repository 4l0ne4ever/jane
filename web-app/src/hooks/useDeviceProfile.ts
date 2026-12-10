import { useMemo } from 'react'
import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import { localStorageKey } from '@/constants/localStorage'
import {
  assessModel,
  benchmarkGpuBandwidth,
  benchmarkMemoryBandwidth,
  estimateBandwidth,
  predictTokensPerSecond,
  bytesReadPerToken,
  updateCalibration,
  ENGINE_SPEED_META,
  type EngineCalibrationMap,
  type FitResult,
  type InferenceEngineId,
  type ModelWeightFormat,
} from '@/lib/deviceProfile'
import { useHardware, type HardwareData } from '@/hooks/useHardware'

interface DeviceProfileState {
  /** Multi-core RAM bandwidth measured on this machine, GB/s. */
  cpuBenchmarkGbps: number | null
  /** GPU (or unified) memory bandwidth measured with WebGPU, GB/s. */
  gpuBenchmarkGbps: number | null
  benchmarkedAt: number | null
  /** Identifies the hardware the benchmark ran on, to re-run after changes. */
  benchmarkedOn: string | null
  /** observed tok/s / predicted tok/s, learned from real chats. */
  calibration: number
  calibrationSamples: number
  /** Per-engine observed/predicted speed factors learned from real chats. */
  engineCalibrations: EngineCalibrationMap
  running: boolean
  runBenchmark: () => Promise<void>
  ensureBenchmark: () => void
  recordObservation: (
    hardware: HardwareData,
    modelBytes: number,
    observedTps: number,
    engine?: InferenceEngineId,
    /** The model's name or id, to tell a mixture-of-experts model by. */
    modelName?: string | null
  ) => void
  resetCalibration: () => void
}

const BENCHMARK_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
let benchmarkScheduled = false

/** Changes when RAM, CPU or GPUs change, so a new machine gets measured anew. */
export function hardwareFingerprint(hw: HardwareData): string {
  return [
    hw.cpu?.name,
    hw.total_memory,
    ...(hw.gpus ?? []).map((g) => `${g.name}:${g.total_memory}`),
  ].join('|')
}

export const useDeviceProfile = create<DeviceProfileState>()(
  persist(
    (set, get) => ({
      cpuBenchmarkGbps: null,
      gpuBenchmarkGbps: null,
      benchmarkedAt: null,
      benchmarkedOn: null,
      calibration: 1,
      calibrationSamples: 0,
      engineCalibrations: {},
      running: false,

      runBenchmark: async () => {
        if (get().running) return
        set({ running: true })
        try {
          let cpu: number | null = null
          try {
            cpu = benchmarkMemoryBandwidth()
          } catch (error) {
            // Allocation can fail on a low-memory machine; fall back to specs.
            console.warn('Memory benchmark failed', error)
          }
          const gpu = await benchmarkGpuBandwidth().catch(() => null)
          const hw = useHardware.getState().hardwareData
          const changed = get().benchmarkedOn !== hardwareFingerprint(hw)
          set({
            cpuBenchmarkGbps: cpu,
            gpuBenchmarkGbps: gpu,
            benchmarkedAt: Date.now(),
            benchmarkedOn: hardwareFingerprint(hw),
            // Calibration learned on other hardware does not transfer.
            ...(changed
              ? { calibration: 1, calibrationSamples: 0, engineCalibrations: {} }
              : {}),
          })
        } finally {
          set({ running: false })
        }
      },

      ensureBenchmark: () => {
        if (benchmarkScheduled || get().running) return
        const { benchmarkedAt, benchmarkedOn } = get()
        const hw = useHardware.getState().hardwareData
        const fresh =
          benchmarkedAt &&
          Date.now() - benchmarkedAt < BENCHMARK_MAX_AGE_MS &&
          (!hw.total_memory || benchmarkedOn === hardwareFingerprint(hw))
        if (fresh) return
        benchmarkScheduled = true
        const run = () => {
          benchmarkScheduled = false
          void get().runBenchmark()
        }
        if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
          window.requestIdleCallback(run, { timeout: 5000 })
        } else {
          setTimeout(run, 1500)
        }
      },

      recordObservation: (hardware, modelBytes, observedTps, engine, modelName) => {
        const {
          calibration,
          calibrationSamples,
          engineCalibrations,
          cpuBenchmarkGbps,
          gpuBenchmarkGbps,
        } = get()
        const bw = estimateBandwidth(hardware, modelBytes, {
          cpuGbps: cpuBenchmarkGbps,
          gpuGbps: gpuBenchmarkGbps,
        })
        const predicted = predictTokensPerSecond(bytesReadPerToken(modelBytes, modelName), bw, 1)
        const patch: Partial<DeviceProfileState> = {}
        if (!engine || engine === 'llamacpp' || engine === 'ollama') {
          const next = updateCalibration(calibration, calibrationSamples, observedTps, predicted)
          patch.calibration = next
          patch.calibrationSamples = calibrationSamples + 1
        }
        if (engine && engine in ENGINE_SPEED_META) {
          const prev = engineCalibrations[engine] ?? {
            factor: ENGINE_SPEED_META[engine].defaultMultiplier,
            samples: 0,
          }
          const nextFactor = updateCalibration(prev.factor, prev.samples, observedTps, predicted)
          patch.engineCalibrations = {
            ...engineCalibrations,
            [engine]: { factor: nextFactor, samples: prev.samples + 1 },
          }
        }
        set(patch)
      },

      resetCalibration: () =>
        set({ calibration: 1, calibrationSamples: 0, engineCalibrations: {} }),
    }),
    {
      name: localStorageKey.deviceProfile,
      storage: createJSONStorage(() => localStorage),
      // v1: speeds are predicted from the bytes a token reads (MoE models
      // read only their active experts). Factors learned against the old
      // whole-model prediction do not carry over, so they start again.
      version: 1,
      migrate: (persisted, version) => {
        const state = (persisted ?? {}) as Partial<DeviceProfileState>
        if (version < 1) {
          return { ...state, calibration: 1, calibrationSamples: 0, engineCalibrations: {} }
        }
        return state
      },
      partialize: (s) => ({
        cpuBenchmarkGbps: s.cpuBenchmarkGbps,
        gpuBenchmarkGbps: s.gpuBenchmarkGbps,
        benchmarkedAt: s.benchmarkedAt,
        benchmarkedOn: s.benchmarkedOn,
        calibration: s.calibration,
        calibrationSamples: s.calibrationSamples,
        engineCalibrations: s.engineCalibrations,
      }),
    }
  )
)

/** The measured inputs every fit/speed estimate should use. */
export function useMeasuredProfile() {
  const cpuBenchmarkGbps = useDeviceProfile((s) => s.cpuBenchmarkGbps)
  const gpuBenchmarkGbps = useDeviceProfile((s) => s.gpuBenchmarkGbps)
  const calibration = useDeviceProfile((s) => s.calibration)
  const engineCalibrations = useDeviceProfile((s) => s.engineCalibrations)
  return useMemo(
    () => ({ cpuBenchmarkGbps, gpuBenchmarkGbps, calibration, engineCalibrations }),
    [cpuBenchmarkGbps, gpuBenchmarkGbps, calibration, engineCalibrations]
  )
}

/** Assess one model against this device with the current profile. */
export function assessWithProfile(
  modelBytes: number | null,
  hardware: HardwareData,
  ctxLength?: number,
  engine?: InferenceEngineId,
  format?: ModelWeightFormat,
  modelName?: string | null
): FitResult {
  const { cpuBenchmarkGbps, gpuBenchmarkGbps, calibration, engineCalibrations } =
    useDeviceProfile.getState()
  return assessModel(modelBytes, hardware, {
    ctxLength,
    cpuBenchmarkGbps,
    gpuBenchmarkGbps,
    calibration,
    engine,
    engineCalibrations,
    format,
    modelName,
  })
}

/** The device-fit verdict for a model size, subscribed to profile updates. */
export function useDeviceFit(
  modelBytes: number | null | undefined,
  ctxLength?: number,
  engine?: InferenceEngineId,
  format?: ModelWeightFormat,
  modelName?: string | null
) {
  const hardware = useHardware((s) => s.hardwareData)
  const profile = useMeasuredProfile()
  return useMemo(
    () =>
      assessModel(modelBytes ?? null, hardware, {
        ctxLength,
        engine,
        format,
        modelName,
        ...profile,
      }),
    [modelBytes, hardware, ctxLength, engine, format, modelName, profile]
  )
}
