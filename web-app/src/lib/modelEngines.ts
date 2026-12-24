/**
 * Which engines can run a model's weights, and why the others cannot.
 *
 * One rule set for every place that offers an engine (the Hub's "Run with",
 * the speed estimates, My models), so a model is never offered to an engine
 * that would refuse it:
 *
 * | weights | llama.cpp | MLX        | Ollama      | LM Studio            | Splash                    |
 * |---------|-----------|------------|-------------|----------------------|---------------------------|
 * | GGUF    | yes       | no         | single file | yes                  | Apple Silicon, its families |
 * | MLX     | no        | Apple Si.  | no          | Apple Silicon (MLX)  | Apple Silicon, its families |
 *
 * Ollama pulls a Hugging Face GGUF as `hf.co/<repo>:<QUANT>`, which takes one
 * file: a quantization split across files is not offered to it. Splash serves
 * only the model families it ships a DFlash2 draft for, recognised before a
 * download by the repository's name and the base models it declares.
 */
import type { InferenceEngineId } from '@/lib/deviceProfile'

export type EngineId = InferenceEngineId
export type WeightFormat = 'gguf' | 'mlx'

/** Why an engine cannot run a model. */
export type EngineBlock =
  /** The engine does not read this weight format. */
  | 'format'
  /** The engine (or this format on it) needs a Mac with Apple Silicon. */
  | 'appleSilicon'
  /** Splash has no draft for the model's family. */
  | 'splashFamily'
  /** One part of a GGUF split across files, which Ollama cannot pull. */
  | 'split'

/** Every engine, Jane's own first. */
export const ENGINE_IDS: readonly EngineId[] = ['llamacpp', 'mlx', 'ollama', 'lmstudio', 'splash']

/** Engines Jane runs itself; the rest are separate apps (see Engines). */
export const BUILT_IN_ENGINES: readonly EngineId[] = ['llamacpp', 'mlx']

export const ENGINE_LABELS: Record<EngineId, string> = {
  llamacpp: 'llama.cpp',
  mlx: 'MLX',
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
  splash: 'Splash',
}

/** The engine Jane runs a format with when nothing else is chosen. */
export function builtInEngine(format: WeightFormat): EngineId {
  return format === 'gguf' ? 'llamacpp' : 'mlx'
}

/**
 * The families of Splash's FAMILIES (install/families.py) at the release Jane
 * pins, used until the installed Splash reports its own. Each family may list
 * fine-tunes of it whose names do not carry the family's.
 */
export const SPLASH_FAMILIES_FALLBACK: readonly string[] = [
  'Qwen3.8-27B',
  'Qwen3.6-35B-A3B',
  'Qwen3.5-122B-A10B',
  'Qwen3.8-Flash-Next',
  'Qwen4-35B-A3B',
  'Flint',
  'Inkling-2-Mini',
]

/** Fine-tunes Splash serves as a family whose name they do not carry. */
const SPLASH_FAMILY_ALIASES: Record<string, readonly string[]> = {
  'qwen3.5-122b-a10b': ['ornith-1.5-122b'],
}

/** What a model's weights are, as far as choosing an engine goes. */
export interface WeightSpec {
  format: WeightFormat
  /**
   * Names the model goes by: its repository (`owner/name` or `name`) and the
   * base models it declares. Splash's family is recognised among them.
   */
  names: readonly string[]
  /** One part of a GGUF split across files (`-00001-of-00003.gguf`). */
  split?: boolean
}

/** The machine, as far as choosing an engine goes. */
export interface EngineHost {
  appleSilicon: boolean
  /** Families the installed Splash serves (or the fallback list). */
  splashFamilies: readonly string[]
}

const SPLIT_GGUF = /-\d{5}-of-\d{5}(\.gguf)?$/i

/** Whether a GGUF file name (or a model id made from one) is one part of a split model. */
export function isSplitGguf(fileNameOrId: string): boolean {
  return SPLIT_GGUF.test(fileNameOrId.trim())
}

function familyPattern(name: string): RegExp {
  const escaped = name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // Whole name parts only: "flint" names Flint, not "Flintlock-7B"; a version
  // must end where the family's does ("qwen3.8-27b", not "qwen3.8-27b2").
  return new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9.])`)
}

/** The Splash family a model belongs to, judged by its names; null for none. */
export function splashFamilyOf(
  names: readonly string[],
  families: readonly string[]
): string | null {
  const candidates = names.map((n) => n.trim().toLowerCase()).filter(Boolean)
  for (const family of families) {
    const forms = [family.toLowerCase(), ...(SPLASH_FAMILY_ALIASES[family.toLowerCase()] ?? [])]
    const patterns = forms.map(familyPattern)
    if (candidates.some((c) => patterns.some((p) => p.test(c)))) return family
  }
  return null
}

/**
 * The names a Hub repository goes by: its own, and each model its
 * `base_model:` tags name (`base_model:quantized:Qwen/Qwen3.6-35B-A3B` and
 * the like).
 */
export function hubModelNames(repoId: string, hfTags: readonly string[] | undefined): string[] {
  const names = [repoId]
  for (const tag of hfTags ?? []) {
    if (!tag.startsWith('base_model:')) continue
    const model = tag.split(':').pop()
    if (model) names.push(model)
  }
  return names
}

/** Why `engine` cannot run `spec` on `host`; null when it can. */
export function engineBlock(engine: EngineId, spec: WeightSpec, host: EngineHost): EngineBlock | null {
  switch (engine) {
    case 'llamacpp':
      return spec.format === 'gguf' ? null : 'format'
    case 'mlx':
      if (spec.format !== 'mlx') return 'format'
      return host.appleSilicon ? null : 'appleSilicon'
    case 'ollama':
      if (spec.format !== 'gguf') return 'format'
      return spec.split ? 'split' : null
    case 'lmstudio':
      // LM Studio's MLX engine is macOS on Apple Silicon only.
      return spec.format === 'mlx' && !host.appleSilicon ? 'appleSilicon' : null
    case 'splash':
      if (!host.appleSilicon) return 'appleSilicon'
      return splashFamilyOf(spec.names, host.splashFamilies) ? null : 'splashFamily'
  }
}

export interface EngineOption {
  engine: EngineId
  /** Null when the engine can run the model. */
  block: EngineBlock | null
}

/** Every engine with whether it can run `spec`, in [`ENGINE_IDS`] order. */
export function engineOptions(spec: WeightSpec, host: EngineHost): EngineOption[] {
  return ENGINE_IDS.map((engine) => ({ engine, block: engineBlock(engine, spec, host) }))
}

/** The engines that can run `spec` on `host`. */
export function compatibleEngines(spec: WeightSpec, host: EngineHost): EngineId[] {
  return engineOptions(spec, host)
    .filter((o) => o.block === null)
    .map((o) => o.engine)
}

/**
 * The model name Splash takes for a Hub file: `owner/repo:VARIANT` for one
 * GGUF of a repository (the file name past the repository's name, as Splash
 * picks a GGUF by), `owner/repo` for an MLX repository.
 */
export function splashModelName(repoId: string, format: WeightFormat, fileName?: string): string {
  if (format === 'mlx' || !fileName) return repoId
  return `${repoId}:${ggufVariantTag(repoId, fileName)}`
}

/**
 * The tag naming one GGUF of a repository, the way Splash's `:VARIANT`,
 * Ollama's `hf.co/<repo>:<tag>` and LM Studio's quantization pick a file:
 * what follows the model name the files share (`Model-UD-Q4_K_M.gguf` ->
 * `UD-Q4_K_M`), else the file's quantization ending.
 */
export function ggufVariantTag(repoId: string, fileName: string): string {
  // A split model is named once for all its parts, without `-00001-of-00002`.
  const stem = fileName
    .split('/')
    .pop()!
    .replace(/\.gguf$/i, '')
    .replace(/-\d{5}-of-\d{5}$/i, '')
  const repoName = repoId.split('/').pop() ?? ''
  const base = repoName.replace(/-GGUF$/i, '')
  // Splash's select_gguf: what follows the model name the files share
  // (Model-UD-Q4_K_M -> UD-Q4_K_M), else a -VARIANT or .VARIANT ending.
  if (base && stem.toLowerCase().startsWith(`${base.toLowerCase()}-`)) {
    return stem.slice(base.length + 1)
  }
  const ending = QUANT_ENDING.exec(stem)
  return ending ? ending[1] : stem
}

/** A quantization at the end of a GGUF name, with Unsloth's UD- prefix. */
const QUANT_ENDING =
  /[-.]((?:UD-)?(?:IQ\d_[A-Z0-9_]+|Q\d_K_[A-Z]+|Q\d_K|Q\d_\d|Q\d|BF16|F16|F32))$/i
