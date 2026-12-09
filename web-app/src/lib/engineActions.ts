/**
 * Carrying out a [VariantPlan]: giving an engine a model by link (no copy) or
 * downloading it with that engine. Separate apps are started first when
 * they are installed but not running.
 */
import { runtimeHost, useLocalRuntimes } from '@/hooks/useLocalRuntimes'
import { useLocalTools } from '@/hooks/useLocalTools'
import {
  splashDraft,
  importLocatedModel,
  linkIntoLmStudio,
  linkIntoOllama,
  lmStudioModelKey,
  ollamaModelName,
} from '@/lib/engineLinks'
import {
  SPLASH_FAMILIES_FALLBACK,
  ggufVariantTag,
  splashFamilyOf,
  type EngineId,
  type WeightFormat,
} from '@/lib/modelEngines'
import { useSplashFamilies } from '@/hooks/useEngineHost'
import type { LinkSource } from '@/lib/variantEnginePlan'

/** One Hub file (GGUF) or repository (MLX), as an engine needs to name it. */
export interface HubVariantRef {
  repoId: string
  format: WeightFormat
  /** The GGUF's path in the repository. */
  fileName?: string
  /** A display name. */
  name: string
  /** Other names the model goes by (base models): find its Splash family. */
  names?: readonly string[]
}

/** The Splash family `ref` belongs to, by the families Splash reported. */
export function splashFamilyOfRef(ref: HubVariantRef): string | null {
  const families = useSplashFamilies.getState().families ?? SPLASH_FAMILIES_FALLBACK
  return splashFamilyOf(
    [...(ref.names ?? []), ref.repoId, ref.name, ref.fileName ?? ''],
    families
  )
}

/**
 * Makes sure Splash's speed-up draft for `ref`'s family is in the Hugging
 * Face cache: Splash serving files already on this computer never downloads
 * it (it asks no Hub then). `onDownload` hears its size before a download.
 */
export async function ensureSplashDraft(
  ref: HubVariantRef,
  onDownload?: (bytes: number) => void
): Promise<void> {
  const family = splashFamilyOfRef(ref)
  if (!family) throw new Error(`Splash runs no model family ${ref.name} belongs to`)
  const draft = await splashDraft(family, false)
  if (draft.missingBytes <= 0) return
  onDownload?.(draft.missingBytes)
  const after = await splashDraft(family, true)
  if (after.missingBytes > 0) throw new Error(`The download of ${draft.repo} did not finish`)
}

/**
 * The tag naming `ref`'s file among its repository's (see [ggufVariantTag]);
 * null for an MLX repository, or a file whose name carries no variant of its
 * own (the whole stem would only repeat the model's name).
 */
export function refTag(ref: HubVariantRef): string | null {
  if (ref.format !== 'gguf' || !ref.fileName) return null
  const tag = ggufVariantTag(ref.repoId, ref.fileName)
  const stem = ref.fileName.split('/').pop()!.replace(/\.gguf$/i, '')
  return tag === stem ? null : tag
}

/** The names each separate app lists a Hub model under, once it has it. */
export function engineModelNames(engine: EngineId, ref: HubVariantRef): string[] {
  const tag = refTag(ref)
  switch (engine) {
    case 'ollama': {
      const linked = ollamaModelName(ref.repoId, tag)
      const pulled = `hf.co/${ref.repoId}${tag ? `:${tag}` : ''}`
      return [pulled, linked, tag ? linked : `${linked}:latest`]
    }
    case 'splash':
      return [tag ? `${ref.repoId}:${tag}` : ref.repoId, ref.repoId]
    default:
      return []
  }
}

/** The id `engine` lists `ref` under among `listed`, matching case-insensitively. */
export function findEngineModel(
  engine: EngineId,
  ref: HubVariantRef,
  listed: readonly string[]
): string | null {
  const wanted = new Set(engineModelNames(engine, ref).map((n) => n.toLowerCase()))
  return listed.find((id) => wanted.has(id.toLowerCase())) ?? null
}

/** Starts a separate app's server when it is installed but stopped. */
export async function ensureRunning(engine: 'ollama' | 'lmstudio'): Promise<void> {
  await useLocalRuntimes.getState().refresh(engine)
  if (useLocalRuntimes.getState().runtimes[engine].running) return
  await useLocalTools.getState().start(engine)
  await useLocalRuntimes.getState().refresh(engine)
  if (!useLocalRuntimes.getState().runtimes[engine].running) {
    throw new Error(`${engine === 'ollama' ? 'Ollama' : 'LM Studio'} did not start`)
  }
}

export interface AddResult {
  /** What to chat with: the id the engine lists the model under. */
  modelId: string | null
  /** LM Studio: whether the link is symbolic (another volume). */
  symbolic?: boolean
  /** Ollama: whether the weights had to be copied (the caller allowed it). */
  copied?: boolean
}

/**
 * Gives `engine` the model at `source` without downloading it. `janeId` names
 * it among Jane's own models (llama.cpp / MLX import it in place).
 */
export async function addToEngine(
  engine: EngineId,
  source: LinkSource,
  ref: HubVariantRef,
  opts: { janeId: string; allowCopy?: boolean; onDraftDownload?: (bytes: number) => void }
): Promise<AddResult> {
  const tag = refTag(ref)
  switch (engine) {
    case 'llamacpp':
    case 'mlx':
      await importLocatedModel({
        format: ref.format,
        id: opts.janeId,
        name: ref.name,
        path: source.path,
        mmprojPath: source.mmprojPath,
      })
      return { modelId: opts.janeId }
    case 'lmstudio': {
      const link = await linkIntoLmStudio({
        source: source.path,
        repoId: ref.repoId,
        fileName: ref.fileName,
        mmprojPath: source.mmprojPath,
      })
      await ensureRunning('lmstudio')
      return { modelId: await lmStudioModelKey(link.path), symbolic: link.kind === 'symbolic' }
    }
    case 'ollama': {
      await ensureRunning('ollama')
      const link = await linkIntoOllama({
        source: source.path,
        name: ollamaModelName(ref.repoId, tag),
        host: runtimeHost('ollama'),
        allowCopy: opts.allowCopy,
      })
      await useLocalRuntimes.getState().refresh('ollama')
      return { modelId: link.name, copied: link.copied }
    }
    case 'splash':
      await ensureSplashDraft(ref, opts.onDraftDownload)
      await useLocalTools.getState().serveSplash(ref.repoId, {
        modelDir: source.path,
        mmprojPath: source.mmprojPath,
      })
      return { modelId: ref.repoId }
  }
}

/**
 * Starts downloading `ref` with a separate app (Jane's own engines download
 * through the Hub's usual path). Splash downloads as it starts the model,
 * which this awaits.
 */
export async function downloadWithEngine(
  engine: 'ollama' | 'lmstudio' | 'splash',
  ref: HubVariantRef
): Promise<void> {
  const tag = refTag(ref)
  const label = `${ref.name}${tag ? ` ${tag}` : ''}`
  if (engine === 'splash') {
    await useLocalTools.getState().serveSplash(tag ? `${ref.repoId}:${tag}` : ref.repoId)
    return
  }
  await ensureRunning(engine)
  // The download runs on; its progress and outcome are the job under
  // [engineDownloadKey]. Only starting the app is awaited here.
  const start = useLocalRuntimes.getState().startDownload
  if (engine === 'ollama') {
    // Ollama pulls one GGUF of a repository as hf.co/<repo>:<tag>.
    void start('ollama', { model: `hf.co/${ref.repoId}${tag ? `:${tag}` : ''}`, label: `${label} (Ollama)` })
  } else {
    void start('lmstudio', {
      model: `https://huggingface.co/${ref.repoId}`,
      quantization: tag ?? undefined,
      label: `${label} (LM Studio)`,
    })
  }
}

/** The job key `useLocalRuntimes` tracks a download from [downloadWithEngine] by. */
export function engineDownloadKey(engine: 'ollama' | 'lmstudio', ref: HubVariantRef): string {
  const tag = refTag(ref)
  return engine === 'ollama'
    ? `ollama::hf.co/${ref.repoId}${tag ? `:${tag}` : ''}::`
    : `lmstudio::https://huggingface.co/${ref.repoId}::${tag ?? ''}`
}

/** A name Hub-style tools accept for one of Jane's models (`jane/<slug>`). */
export function janeRepoId(modelId: string): string {
  const slug =
    (modelId.split('/').pop() ?? modelId)
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/-{2,}/g, '-')
      .replace(/\.{2,}/g, '.')
      .replace(/^[-._]+|[-._]+$/g, '')
      .slice(0, 90) || 'model'
  return `jane/${slug}`
}
