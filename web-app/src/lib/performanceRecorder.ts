import { usePerformanceLog } from '@/hooks/usePerformanceLog'
import { useDeviceProfile } from '@/hooks/useDeviceProfile'
import { useHardware } from '@/hooks/useHardware'
import { runtimeModelBytes } from '@/hooks/useLocalRuntimes'
import type { InferenceEngineId } from '@/lib/deviceProfile'
import type { StepMetadata } from '@/lib/stepMetadata'

/** Replies shorter than this are dominated by warm-up, not decode speed. */
const MIN_TOKENS_FOR_SAMPLE = 24

/** Local inference engines whose real chat speed calibrates per-engine estimates. */
const CALIBRATING_PROVIDERS = new Set<InferenceEngineId>([
  'llamacpp',
  'mlx',
  'splash',
  'ollama',
  'lmstudio',
])

/**
 * Logs a finished reply's speed and, for local llama.cpp-based engines,
 * teaches the device profile how fast this machine really is.
 */
export function recordGeneration(
  provider: string,
  modelId: string,
  metadata: unknown,
  resolveLocalModelBytes?: (modelId: string) => Promise<number | null>
) {
  const meta = metadata as Partial<StepMetadata> | undefined
  const speed = meta?.tokenSpeed
  if (!speed || !(speed.tokenSpeed > 0)) return
  if ((speed.tokenCount ?? 0) < MIN_TOKENS_FOR_SAMPLE) return

  usePerformanceLog.getState().record({
    at: Date.now(),
    modelId,
    provider,
    tokensPerSecond: speed.tokenSpeed,
    promptTokensPerSecond: speed.promptSpeed,
    outputTokens: speed.tokenCount,
    durationMs: speed.durationMs,
  })

  if (!CALIBRATING_PROVIDERS.has(provider as InferenceEngineId)) return
  const engine = provider as InferenceEngineId
  // Splash serving Jane's own files (`jane/<slug>`) reports no size: those
  // are Jane's models, so the resolver knows it.
  const runtimeBytes =
    engine === 'llamacpp' || engine === 'mlx' ? null : runtimeModelBytes(engine, modelId)
  const bytesPromise: Promise<number | null> =
    runtimeBytes != null
      ? Promise.resolve(runtimeBytes)
      : engine === 'llamacpp' || engine === 'mlx' || engine === 'splash'
        ? (resolveLocalModelBytes?.(modelId) ?? Promise.resolve(null))
        : Promise.resolve(null)
  void bytesPromise
    .then((bytes) => {
      if (!bytes) return
      useDeviceProfile
        .getState()
        .recordObservation(
          useHardware.getState().hardwareData,
          bytes,
          speed.tokenSpeed,
          engine,
          modelId
        )
    })
    .catch(() => {})
}
