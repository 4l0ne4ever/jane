import { describe, it, expect } from 'vitest'
import type { HardwareData, GPU } from '@/hooks/useHardware'
import {
  activeWeightFraction,
  assessModel,
  bytesReadPerToken,
  classifyFit,
  estimateBandwidth,
  estimateEngineSpeeds,
  predictTokensPerSecond,
  supportedEnginesForHardware,
  updateCalibration,
} from '../deviceProfile'

const GB = 1024 ** 3

const hw = (overrides: Partial<HardwareData> = {}): HardwareData => ({
  cpu: { arch: 'x86_64', core_count: 8, extensions: [], name: 'Intel Core i7', usage: 0 },
  gpus: [],
  os_type: 'windows',
  os_name: 'windows',
  total_memory: 16 * 1024,
  ...overrides,
})

const mac = (name: string, ramGb: number) =>
  hw({
    cpu: { arch: 'aarch64', core_count: 10, extensions: [], name, usage: 0 },
    os_type: 'macos',
    total_memory: ramGb * 1024,
  })

const gpu = (name: string, vramGb: number): GPU => ({
  name,
  total_memory: vramGb * 1024,
  vendor: 'NVIDIA',
  uuid: 'x',
  driver_version: '1',
  nvidia_info: null,
  vulkan_info: null,
})

describe('estimateBandwidth', () => {
  it('reads Apple chip tiers, most specific first', () => {
    expect(estimateBandwidth(mac('Apple M1', 8), GB).gbps).toBe(68)
    expect(estimateBandwidth(mac('Apple M4 Pro', 24), GB).gbps).toBe(273)
    expect(estimateBandwidth(mac('Apple M3 Max', 64), GB).gbps).toBe(400)
  })

  it('uses the GPU when the model fits in VRAM', () => {
    const b = estimateBandwidth(hw({ gpus: [gpu('NVIDIA GeForce RTX 4090', 24)] }), 8 * GB)
    expect(b.source).toBe('gpu')
    expect(b.gbps).toBe(1008)
  })

  it('blends GPU and RAM bandwidth when the model spills out of VRAM', () => {
    const b = estimateBandwidth(hw({ gpus: [gpu('RTX 3060', 8)] }), 16 * GB, { cpuGbps: 40 })
    // Effective (already includes efficiency): between pure-RAM and pure-GPU speed.
    expect(b.gbps * b.efficiency).toBeGreaterThan(40 * 0.45)
    expect(b.gbps * b.efficiency).toBeLessThan(360 * 0.6)
  })

  it('prefers a measured CPU figure over the default', () => {
    expect(estimateBandwidth(hw(), GB, { cpuGbps: 55 })).toMatchObject({ gbps: 55, source: 'cpu-benchmark' })
    expect(estimateBandwidth(hw(), GB, {}).source).toBe('cpu-default')
  })

  it('prefers a measured GPU figure over the chip spec table', () => {
    expect(estimateBandwidth(mac('Apple M1', 8), GB, { gpuGbps: 61 })).toMatchObject({
      gbps: 61,
      source: 'gpu-benchmark',
    })
    expect(
      estimateBandwidth(hw({ gpus: [gpu('Some Unknown GPU', 12)] }), GB, { gpuGbps: 410 })
    ).toMatchObject({ gbps: 410, source: 'gpu-benchmark' })
  })

  it('applies less loss to measured figures than to specs', () => {
    const spec = estimateBandwidth(mac('Apple M2', 16), GB)
    const measured = estimateBandwidth(mac('Apple M2', 16), GB, { gpuGbps: 100 })
    expect(measured.efficiency).toBeGreaterThan(spec.efficiency)
  })
})

describe('predictTokensPerSecond', () => {
  it('scales inversely with model size and linearly with calibration', () => {
    const bw = { gbps: 100, efficiency: 0.6 }
    const small = predictTokensPerSecond(2 * GB, bw)
    const big = predictTokensPerSecond(8 * GB, bw)
    expect(small / big).toBeCloseTo(4)
    expect(predictTokensPerSecond(2 * GB, bw, 0.5)).toBeCloseTo(small / 2)
  })

  it('returns 0 for missing inputs', () => {
    expect(predictTokensPerSecond(0, { gbps: 100, efficiency: 0.6 })).toBe(0)
    expect(predictTokensPerSecond(GB, { gbps: 0, efficiency: 0.6 })).toBe(0)
  })

  it('keeps small CPU-only model estimates realistic instead of 200+ tok/s', () => {
    const cpuHw = hw({ total_memory: 16 * 1024 })
    const res = assessModel(0.61 * GB, cpuHw, { cpuBenchmarkGbps: 40 })
    expect(res.tokensPerSecond!).toBeGreaterThan(15)
    expect(res.tokensPerSecond!).toBeLessThan(40)
  })
})

describe('classifyFit', () => {
  it('never calls a model that does not fit in memory anything but heavy', () => {
    expect(classifyFit('red', 100)).toBe('heavy')
  })
  it('downgrades on speed', () => {
    expect(classifyFit('green', 2)).toBe('heavy')
    expect(classifyFit('green', 8)).toBe('ok')
    expect(classifyFit('green', 30)).toBe('smooth')
    expect(classifyFit('yellow', 30)).toBe('ok')
  })
  it('passes unknown through', () => {
    expect(classifyFit('unknown', 30)).toBe('unknown')
  })
})

describe('assessModel', () => {
  it('rates a small model smooth and a huge one heavy on a 16 GB M2', () => {
    const m2 = mac('Apple M2', 16)
    expect(assessModel(2.5 * GB, m2).fit).toBe('smooth')
    expect(assessModel(20 * GB, m2).fit).toBe('heavy')
  })

  it('is unknown without a size', () => {
    expect(assessModel(null, hw()).fit).toBe('unknown')
  })
})

describe('updateCalibration', () => {
  it('moves toward the observed ratio and clamps outliers', () => {
    const next = updateCalibration(1, 0, 10, 20)
    expect(next).toBeCloseTo(0.75)
    expect(updateCalibration(1, 10, 1000, 1)).toBeCloseTo(0.8 + 3 * 0.2)
  })
  it('ignores empty observations', () => {
    expect(updateCalibration(1.2, 5, 0, 10)).toBe(1.2)
  })
})

describe('estimateEngineSpeeds', () => {
  it('includes MLX and Splash on Apple Silicon and excludes them on Windows', () => {
    const m2 = mac('Apple M2', 16)
    expect(supportedEnginesForHardware(m2)).toEqual([
      'llamacpp',
      'mlx',
      'splash',
      'ollama',
      'lmstudio',
    ])
    expect(supportedEnginesForHardware(hw())).toEqual(['llamacpp', 'ollama', 'lmstudio'])
    expect(supportedEnginesForHardware(m2, 'gguf')).toEqual([
      'llamacpp',
      'splash',
      'ollama',
      'lmstudio',
    ])
    expect(supportedEnginesForHardware(m2, 'mlx')).toEqual(['mlx', 'splash', 'lmstudio'])
  })

  it('uses per-engine calibration when available and keeps defaults for others', () => {
    const m2 = mac('Apple M2', 16)
    const speeds = estimateEngineSpeeds(4 * GB, m2, {
      engineCalibrations: {
        splash: { factor: 2.5, samples: 3 },
      },
    })
    const llama = speeds.find((s) => s.engine === 'llamacpp')!
    const splash = speeds.find((s) => s.engine === 'splash')!
    expect(llama.calibrated).toBe(false)
    expect(splash.calibrated).toBe(true)
    expect(splash.tokensPerSecond).toBeGreaterThan(llama.tokensPerSecond * 2)
  })

  it('returns the requested engine speed as primary tokensPerSecond in assessModel', () => {
    const m2 = mac('Apple M2', 16)
    const asLlama = assessModel(4 * GB, m2, { engine: 'llamacpp' })
    const asSplash = assessModel(4 * GB, m2, { engine: 'splash' })
    expect(asSplash.tokensPerSecond!).toBeGreaterThan(asLlama.tokensPerSecond!)
    expect(asSplash.engineSpeeds.length).toBe(5)
  })
})

describe('mixture-of-experts models', () => {
  it('reads the active share from names that state it', () => {
    expect(activeWeightFraction('Qwen3.6-35B-A3B-UD-IQ3_XXS')).toBeCloseTo(3 / 35)
    expect(activeWeightFraction('jane/Qwen3.6-35B-A3B-UD-IQ3_XXS')).toBeCloseTo(3 / 35)
    expect(activeWeightFraction('qwen3:30b-a3b')).toBeCloseTo(3 / 30)
    expect(activeWeightFraction('gemma-4-26B-A4B-it')).toBeCloseTo(4 / 26)
    expect(activeWeightFraction('Qwen3-235B-A22B-Instruct')).toBeCloseTo(22 / 235)
    expect(activeWeightFraction('Mixtral-8x7B-Instruct-v0.1')).toBeCloseTo(0.275)
    expect(activeWeightFraction('gpt-oss-20b')).toBeCloseTo(3.6 / 21)
    expect(activeWeightFraction('openai/gpt-oss-120b')).toBeCloseTo(5.1 / 117)
  })

  it('treats every other model as dense', () => {
    for (const name of [
      'Jan-v3.5-4B-Q4_K_XL',
      'Qwen3.8-27B-GGUF:UD-Q4_K_M',
      'Llama-3.1-8B-Instruct',
      'gemma-4-E4B-it-MLX-4bit',
      'model-Q4_K_M',
      '',
      null,
      undefined,
    ]) {
      expect(activeWeightFraction(name)).toBe(1)
    }
  })

  it('reads all of a dense model per token and much less of an MoE one', () => {
    expect(bytesReadPerToken(3 * GB, 'Jan-v3.5-4B')).toBe(3 * GB)
    const moe = bytesReadPerToken(15 * GB, 'Qwen3.6-35B-A3B')
    expect(moe).toBeLessThan(15 * GB * 0.2)
    expect(moe).toBeGreaterThan(15 * GB * (3 / 35))
  })

  // Measured on an Apple M4 (WebGPU bandwidth 85 GB/s): llama.cpp decodes a
  // 3.0 GB dense 4B at 31.7 tok/s and the 15 GB Qwen3.6-35B-A3B at 34 tok/s;
  // Splash decodes the latter at 61 tok/s.
  it('predicts measured speeds within a third', () => {
    const m4 = mac('Apple M4', 24)
    const opts = { gpuBenchmarkGbps: 85 }
    const speed = (bytes: number, name: string, engine: string) =>
      estimateEngineSpeeds(bytes, m4, { ...opts, modelName: name }).find(
        (s) => s.engine === engine
      )!.tokensPerSecond
    const within = (got: number, want: number) => {
      expect(got).toBeGreaterThan(want * 0.67)
      expect(got).toBeLessThan(want * 1.33)
    }
    within(speed(3.0e9, 'Jan-v3.5-4B-Q4_K_XL', 'llamacpp'), 31.7)
    within(speed(14.97e9, 'Qwen3.6-35B-A3B-UD-IQ3_XXS', 'llamacpp'), 34)
    within(speed(14.97e9, 'jane/Qwen3.6-35B-A3B-UD-IQ3_XXS', 'splash'), 61)
  })

  it('needs the memory of the whole model whatever its speed', () => {
    const m4 = mac('Apple M4', 16)
    const dense = assessModel(15 * GB, m4, { modelName: 'Some-32B-Dense' })
    const moe = assessModel(15 * GB, m4, { modelName: 'Qwen3.6-35B-A3B' })
    expect(moe.memoryTier).toBe(dense.memoryTier)
    expect(moe.tokensPerSecond!).toBeGreaterThan(dense.tokensPerSecond! * 4)
  })
})
