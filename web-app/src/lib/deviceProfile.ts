/**
 * How well a model will run on this machine, in words a non-technical user
 * can act on: "smooth", "ok", "heavy".
 *
 * Two signals are combined:
 *   1. Memory fit -- `estimateModelFit` (weights + KV cache vs. usable RAM/VRAM).
 *   2. Speed -- token generation is memory-bandwidth bound, so
 *        tok/s ~= effective bandwidth / bytes read per token (~ model size).
 *      Bandwidth comes from a chip/GPU lookup, a short in-app memory benchmark
 *      for CPU-only machines, and is then calibrated against the tok/s this
 *      machine actually achieved in chat.
 */
import type { HardwareData } from '@/hooks/useHardware'
import {
  DEFAULT_CTX_LENGTH,
  estimateModelFit,
  isAppleSilicon,
  type FitTier,
} from '@/lib/modelCompatibility'

export type DeviceFit = 'smooth' | 'ok' | 'heavy' | 'unknown'

export type InferenceEngineId = 'llamacpp' | 'mlx' | 'splash' | 'ollama' | 'lmstudio'

export interface EngineSpeedEstimate {
  engine: InferenceEngineId
  label: string
  tokensPerSecond: number
  /** True when calibrated from real replies on this engine. */
  calibrated: boolean
}

export type EngineCalibrationMap = Partial<
  Record<InferenceEngineId, { factor: number; samples: number }>
>

export type ModelWeightFormat = 'gguf' | 'mlx' | 'any'

export const ENGINE_SPEED_META: Record<
  InferenceEngineId,
  {
    label: string
    defaultMultiplier: number
    appleSiliconOnly?: boolean
    formats: readonly ('gguf' | 'mlx')[]
  }
> = {
  llamacpp: { label: 'llama.cpp', defaultMultiplier: 1.0, formats: ['gguf'] },
  mlx: { label: 'MLX', defaultMultiplier: 1.15, appleSiliconOnly: true, formats: ['mlx'] },
  splash: {
    label: 'Splash',
    defaultMultiplier: 1.85,
    appleSiliconOnly: true,
    formats: ['gguf', 'mlx'],
  },
  ollama: { label: 'Ollama', defaultMultiplier: 0.95, formats: ['gguf'] },
  lmstudio: { label: 'LM Studio', defaultMultiplier: 0.98, formats: ['gguf', 'mlx'] },
}

export function supportedEnginesForHardware(
  hardware: HardwareData,
  format: ModelWeightFormat = 'any'
): InferenceEngineId[] {
  const apple = isAppleSilicon(hardware)
  return (Object.keys(ENGINE_SPEED_META) as InferenceEngineId[]).filter((id) => {
    const meta = ENGINE_SPEED_META[id]
    if (meta.appleSiliconOnly && !apple) return false
    if (format !== 'any' && !meta.formats.includes(format)) return false
    return true
  })
}

export interface BandwidthEstimate {
  /** GB/s of the memory the model would be read from. */
  gbps: number
  /**
   * Where the figure came from. `*-benchmark` values were measured on this
   * machine; the rest are the published spec of the detected chip/GPU and are
   * only used when measuring is not possible.
   */
  source: 'gpu-benchmark' | 'apple-chip' | 'gpu' | 'cpu-benchmark' | 'cpu-default'
  label: string
  /** Fraction of `gbps` a decoder actually sustains. */
  efficiency: number
}

/** Bandwidth this machine measured itself (null when it could not). */
export interface MeasuredBandwidth {
  cpuGbps?: number | null
  gpuGbps?: number | null
}

export interface FitResult {
  fit: DeviceFit
  memoryTier: FitTier
  /** Predicted decode speed for the active engine, already calibrated. */
  tokensPerSecond: number | null
  /** Predicted decode speed across every inference engine supported on this machine. */
  engineSpeeds: EngineSpeedEstimate[]
}

/** Fraction of *spec* bandwidth llama.cpp-class engines reach while decoding on GPU/unified memory. */
const SPEC_EFFICIENCY = 0.6
/** Measured GPU copy bandwidth is already an achieved figure, so less is lost. */
const MEASURED_EFFICIENCY = 0.85
/** CPU decode is partly compute/cache bound, sustaining a smaller share of RAM copy bandwidth. */
const CPU_EFFICIENCY = 0.45
/** Per-token fixed CPU overhead (attention, sampling, thread sync) so tiny CPU models don't explode to 200+ tok/s. */
const CPU_TOKEN_OVERHEAD_SEC = 0.008

/** tok/s below this feels broken in chat; above SMOOTH it reads like typing. */
export const HEAVY_TPS = 4
export const SMOOTH_TPS = 12

const APPLE_CHIPS: [RegExp, number][] = [
  [/M1 Ultra/i, 800],
  [/M1 Max/i, 400],
  [/M1 Pro/i, 200],
  [/M1/i, 68],
  [/M2 Ultra/i, 800],
  [/M2 Max/i, 400],
  [/M2 Pro/i, 200],
  [/M2/i, 100],
  [/M3 Ultra/i, 800],
  [/M3 Max/i, 400],
  [/M3 Pro/i, 150],
  [/M3/i, 100],
  [/M4 Max/i, 546],
  [/M4 Pro/i, 273],
  [/M4/i, 120],
  [/M5 Max/i, 614],
  [/M5 Pro/i, 307],
  [/M5/i, 153],
]

const GPUS: [RegExp, number][] = [
  [/5090/, 1792],
  [/5080/, 960],
  [/5070 Ti/i, 896],
  [/5070/, 672],
  [/5060 Ti/i, 448],
  [/5060/, 448],
  [/4090/, 1008],
  [/4080/, 717],
  [/4070 Ti/i, 504],
  [/4070/, 504],
  [/4060 Ti/i, 288],
  [/4060/, 272],
  [/3090/, 936],
  [/3080/, 760],
  [/3070/, 448],
  [/3060 Ti/i, 448],
  [/3060/, 360],
  [/3050/, 224],
  [/2080/, 448],
  [/2070/, 448],
  [/2060/, 336],
  [/1660/, 192],
  [/1080/, 320],
  [/1070/, 256],
  [/7900 XTX/i, 960],
  [/7900/i, 800],
  [/7800/i, 624],
  [/7700/i, 432],
  [/7600/i, 288],
  [/6900|6950/i, 512],
  [/6800/i, 512],
  [/6700/i, 384],
  [/6600/i, 224],
  [/Arc A770/i, 560],
  [/Arc A750/i, 512],
  [/Arc B580/i, 456],
]

/** Typical dual-channel DDR4/DDR5 desktop or laptop. */
const CPU_DEFAULT_GBPS = 40

function appleChipBandwidth(cpuName: string): number | null {
  for (const [re, gbps] of APPLE_CHIPS) if (re.test(cpuName)) return gbps
  return /Apple/i.test(cpuName) ? 100 : null
}

function gpuBandwidth(gpuName: string): number {
  for (const [re, gbps] of GPUS) if (re.test(gpuName)) return gbps
  return 300
}

const MIB = 1024 * 1024

/**
 * The memory a model of `modelBytes` will be read from, and its bandwidth.
 * A model that does not fit in VRAM is split, and each token then pays for
 * the slower half too -- modelled as time-weighted bandwidth.
 */
export function estimateBandwidth(
  hardware: HardwareData,
  modelBytes: number,
  measured: MeasuredBandwidth = {}
): BandwidthEstimate {
  const cpuGbps = measured.cpuGbps && measured.cpuGbps > 0 ? measured.cpuGbps : null
  const gpuMeasured = measured.gpuGbps && measured.gpuGbps > 0 ? measured.gpuGbps : null
  const cpu = {
    gbps: cpuGbps ?? CPU_DEFAULT_GBPS,
    source: (cpuGbps ? 'cpu-benchmark' : 'cpu-default') as BandwidthEstimate['source'],
    efficiency: CPU_EFFICIENCY,
  }

  if (isAppleSilicon(hardware)) {
    const label = hardware.cpu?.name || 'Apple Silicon'
    if (gpuMeasured) {
      return { gbps: gpuMeasured, source: 'gpu-benchmark', label, efficiency: MEASURED_EFFICIENCY }
    }
    const gbps = appleChipBandwidth(hardware.cpu?.name ?? '') ?? 100
    return { gbps, source: 'apple-chip', label, efficiency: SPEC_EFFICIENCY }
  }

  const gpus = (hardware.gpus ?? []).filter((g) => (g.total_memory ?? 0) > 0)
  const best = [...gpus].sort((a, b) => b.total_memory - a.total_memory)[0]
  if (best) {
    const gpu = gpuMeasured
      ? { gbps: gpuMeasured, source: 'gpu-benchmark' as const, efficiency: MEASURED_EFFICIENCY }
      : { gbps: gpuBandwidth(best.name), source: 'gpu' as const, efficiency: SPEC_EFFICIENCY }
    const vramBytes = Math.max(0, best.total_memory * MIB - 1.5 * 1024 ** 3)
    if (modelBytes <= vramBytes) return { ...gpu, label: best.name }
    // Split model: every token reads both parts, so time per byte adds up.
    const onGpu = vramBytes / modelBytes
    const effGpu = gpu.gbps * gpu.efficiency
    const effCpu = cpu.gbps * cpu.efficiency
    const effective = 1 / (onGpu / effGpu + (1 - onGpu) / effCpu)
    return { gbps: effective, source: gpu.source, label: `${best.name} + RAM`, efficiency: 1 }
  }

  return { ...cpu, label: hardware.cpu?.name || 'CPU' }
}

/**
 * The share of a model's weights read for each generated token. A dense model
 * reads all of them; a mixture-of-experts model reads only its shared layers
 * and the few experts the router picks, so a 35B-A3B model decodes about as
 * fast as a 3B one while needing the memory of a 35B one. Taken from the
 * name, where MoE releases state it:
 *   - `35B-A3B`, `30b-a3b`, `26B-A4B`: total and active parameters;
 *   - `8x7B`: N experts of which 2 run (Mixtral's layout);
 *   - gpt-oss, which publishes its active counts separately.
 * Anything else counts as dense (1).
 */
export function activeWeightFraction(name: string | null | undefined): number {
  if (!name) return 1
  const clamp = (f: number) => Math.min(1, Math.max(0.02, f))
  const activeOf = /(\d+(?:\.\d+)?)B[-_.]A(\d+(?:\.\d+)?)B(?![a-z])/i.exec(name)
  if (activeOf) {
    const total = Number(activeOf[1])
    const active = Number(activeOf[2])
    if (total > 0 && active > 0 && active < total) return clamp(active / total)
  }
  const experts = /(?:^|[^\d.])(\d+)x(\d+(?:\.\d+)?)B(?![a-z])/i.exec(name)
  if (experts) {
    const count = Number(experts[1])
    // Two experts per token, plus the attention and embeddings every token uses.
    if (count > 2) return clamp((2 / count) * 1.1)
  }
  const gptOss = /gpt-oss[-_]?(\d+)b/i.exec(name)
  if (gptOss) return Number(gptOss[1]) >= 100 ? 5.1 / 117 : 3.6 / 21
  return 1
}

/**
 * A mixture-of-experts model decodes slower than its active weights alone
 * suggest: routing, scattered expert reads and the attention every token
 * runs. Measured on an M4: Qwen3.6-35B-A3B decodes at 34 tok/s in llama.cpp
 * and 61 tok/s in Splash, 0.6 of what 3B of 35B would give on both.
 */
const MOE_DECODE_EFFICIENCY = 0.6

/**
 * The bytes a model effectively reads per generated token: all of a dense
 * model, and for a mixture-of-experts model its active share, slowed by
 * [MOE_DECODE_EFFICIENCY]. Speeds are predicted and calibrated on this, so
 * replies from dense and MoE models teach the same factor.
 */
export function bytesReadPerToken(modelBytes: number, modelName?: string | null): number {
  const fraction = activeWeightFraction(modelName)
  return fraction < 1 ? (modelBytes * fraction) / MOE_DECODE_EFFICIENCY : modelBytes
}

export function predictTokensPerSecond(
  modelBytes: number,
  bandwidth: Pick<BandwidthEstimate, 'gbps' | 'efficiency'> & {
    source?: BandwidthEstimate['source']
  },
  calibration = 1
): number {
  if (!(modelBytes > 0) || !(bandwidth.gbps > 0)) return 0
  const memSecondsPerToken = modelBytes / (bandwidth.gbps * 1e9 * bandwidth.efficiency)
  const isCpu =
    bandwidth.source === 'cpu-benchmark' || bandwidth.source === 'cpu-default'
  const overhead = isCpu ? CPU_TOKEN_OVERHEAD_SEC : 0
  return (1 / (memSecondsPerToken + overhead)) * calibration
}

export function classifyFit(
  memoryTier: FitTier,
  tokensPerSecond: number | null
): DeviceFit {
  if (memoryTier === 'unknown') return 'unknown'
  if (memoryTier === 'red') return 'heavy'
  if (tokensPerSecond != null && tokensPerSecond < HEAVY_TPS) return 'heavy'
  if (memoryTier === 'yellow') return 'ok'
  if (tokensPerSecond != null && tokensPerSecond < SMOOTH_TPS) return 'ok'
  return 'smooth'
}

export function estimateEngineSpeeds(
  modelBytes: number,
  hardware: HardwareData,
  opts: {
    cpuBenchmarkGbps?: number | null
    gpuBenchmarkGbps?: number | null
    calibration?: number
    engineCalibrations?: EngineCalibrationMap
    format?: ModelWeightFormat
    /** The model's name or id, to tell a mixture-of-experts model by. */
    modelName?: string | null
  } = {}
): EngineSpeedEstimate[] {
  // Where the weights live depends on all of them; what one token reads, on
  // the active share only.
  const bw = estimateBandwidth(hardware, modelBytes, {
    cpuGbps: opts.cpuBenchmarkGbps,
    gpuGbps: opts.gpuBenchmarkGbps,
  })
  const baseTps = predictTokensPerSecond(bytesReadPerToken(modelBytes, opts.modelName), bw, 1)
  const fallbackCal = opts.calibration ?? 1

  return supportedEnginesForHardware(hardware, opts.format ?? 'any').map((engine) => {
    const meta = ENGINE_SPEED_META[engine]
    const cal = opts.engineCalibrations?.[engine]
    const calibrated = Boolean(cal && cal.samples > 0 && cal.factor > 0)
    const tps = calibrated
      ? baseTps * cal!.factor
      : baseTps * meta.defaultMultiplier * fallbackCal
    return {
      engine,
      label: meta.label,
      tokensPerSecond: Math.round(tps * 10) / 10,
      calibrated,
    }
  })
}

export function assessModel(
  modelBytes: number | null,
  hardware: HardwareData,
  opts: {
    ctxLength?: number
    cpuBenchmarkGbps?: number | null
    gpuBenchmarkGbps?: number | null
    calibration?: number
    engine?: InferenceEngineId
    engineCalibrations?: EngineCalibrationMap
    format?: ModelWeightFormat
    /** The model's name or id, to tell a mixture-of-experts model by. */
    modelName?: string | null
  } = {}
): FitResult {
  const memoryTier = estimateModelFit(
    modelBytes,
    opts.ctxLength ?? DEFAULT_CTX_LENGTH,
    hardware
  )
  if (memoryTier === 'unknown' || !modelBytes) {
    return { fit: 'unknown', memoryTier, tokensPerSecond: null, engineSpeeds: [] }
  }
  const engineSpeeds = estimateEngineSpeeds(modelBytes, hardware, opts)
  const targetEngine = opts.engine ?? 'llamacpp'
  const matched =
    engineSpeeds.find((e) => e.engine === targetEngine) ?? engineSpeeds[0]
  const tps = matched ? matched.tokensPerSecond : 0
  return {
    fit: classifyFit(memoryTier, tps),
    memoryTier,
    tokensPerSecond: tps,
    engineSpeeds,
  }
}

/**
 * Single-threaded copy throughput of this machine's RAM, in GB/s. The webview
 * can only drive one core, so the result is scaled to the multi-core figure
 * llama.cpp sees on CPU (it reads with every core). Runs in ~100-300 ms.
 */
export function benchmarkMemoryBandwidth(): number {
  const len = 16 * 1024 * 1024 // 128 MB per Float64Array
  const src = new Float64Array(len)
  const dst = new Float64Array(len)
  for (let i = 0; i < len; i += 4096) src[i] = i
  dst.set(src) // warm-up: fault the pages in
  const rounds = 4
  const t0 = performance.now()
  for (let r = 0; r < rounds; r++) dst.set(src)
  const seconds = (performance.now() - t0) / 1000
  if (!Number.isFinite(seconds) || seconds <= 0) return 40
  // A copy reads and writes every byte.
  const singleCore = (rounds * len * 8 * 2) / seconds / 1e9
  const MULTI_CORE_FACTOR = 1.4
  return Math.round(Math.min(65, Math.max(8, singleCore * MULTI_CORE_FACTOR)))
}

/**
 * Updates a calibration factor (observed / predicted) with an exponential
 * moving average, ignoring outliers that come from tiny replies or a model
 * that was still loading.
 */
export function updateCalibration(
  current: number,
  samples: number,
  observedTps: number,
  predictedTps: number
): number {
  if (!(observedTps > 0) || !(predictedTps > 0)) return current
  const ratio = Math.min(3, Math.max(0.2, observedTps / predictedTps))
  const alpha = samples < 3 ? 0.5 : 0.2
  return current * (1 - alpha) + ratio * alpha
}

/**
 * GPU memory bandwidth measured with WebGPU buffer copies, in GB/s. On Apple
 * Silicon this is the unified memory the Metal backend reads weights from; on
 * a PC it is the VRAM of the adapter the OS calls high-performance. Returns
 * null where the webview has no WebGPU (e.g. Linux WebKitGTK).
 */
export async function benchmarkGpuBandwidth(): Promise<number | null> {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const gpu = (navigator as any).gpu
  if (!gpu) return null
  let device: any = null
  try {
    const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' })
    if (!adapter) return null
    device = await adapter.requestDevice()
    const size = Math.min(256 * 1024 * 1024, Number(adapter.limits?.maxBufferSize ?? 0) || 0)
    if (size < 32 * 1024 * 1024) return null
    const COPY_SRC = 0x0004
    const COPY_DST = 0x0008
    const a = device.createBuffer({ size, usage: COPY_SRC | COPY_DST })
    const b = device.createBuffer({ size, usage: COPY_SRC | COPY_DST })
    const run = async (n: number) => {
      const enc = device.createCommandEncoder()
      for (let i = 0; i < n; i++) {
        if (i % 2 === 0) enc.copyBufferToBuffer(a, 0, b, 0, size)
        else enc.copyBufferToBuffer(b, 0, a, 0, size)
      }
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
    }
    await run(2) // warm-up: allocate and page in both buffers
    const rounds = 12
    const t0 = performance.now()
    await run(rounds)
    const seconds = (performance.now() - t0) / 1000
    a.destroy()
    b.destroy()
    // Each copy reads and writes `size` bytes.
    const gbps = (2 * size * rounds) / seconds / 1e9
    return Number.isFinite(gbps) && gbps > 1 ? Math.round(gbps) : null
  } catch (error) {
    console.warn('GPU bandwidth benchmark failed', error)
    return null
  } finally {
    device?.destroy?.()
  }
  /* eslint-enable @typescript-eslint/no-explicit-any */
}
