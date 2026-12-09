/**
 * Giving a model already on this machine to another engine without a second
 * copy of its weights (see `core::local_tools::engines`): LM Studio and
 * Ollama get a hard link to the same file, Splash serves it in place, and
 * llama.cpp / MLX import it in place.
 */
import { invoke } from '@tauri-apps/api/core'
import { EngineManager } from '@janhq/core'
import type { WeightFormat } from '@/lib/modelEngines'

export type CopyStore = 'jane' | 'huggingface' | 'lmstudio' | 'ollama'

/** A copy of a model found on this machine. */
export interface ModelCopy {
  store: CopyStore
  /** The GGUF file, or the MLX folder. */
  path: string
  size_bytes: number
  /** For a copy among Jane's own models: the id Jane keeps it under (which
   *  need not be the Hub's: onboarding and older listings name it otherwise). */
  model_id?: string
}

export interface LocateRequest {
  repoId: string
  format: WeightFormat
  /** The GGUF's path in the repository. */
  fileName?: string
  sha256?: string
  sizeBytes?: number
}

/** Copies of a Hub model already on this machine (Jane's own models, Hugging Face cache, LM Studio, Ollama). */
export function locateModelCopies(request: LocateRequest): Promise<ModelCopy[]> {
  return invoke<ModelCopy[]>('locate_model_copies', { request })
}

/** Where one of Jane's own models keeps its weights. */
export interface JaneModelFiles {
  path: string
  mmproj_path: string | null
  size_bytes: number
}

export function janeModelFiles(
  engine: 'llamacpp' | 'mlx',
  modelId: string
): Promise<JaneModelFiles> {
  return invoke<JaneModelFiles>('jane_model_files', { engine, modelId })
}

/** How a model got into LM Studio's folder. */
export type LinkKind = 'hard' | 'symbolic' | 'existing'

export interface LmStudioLink {
  path: string
  kind: LinkKind
}

/** Links a GGUF (or MLX folder) into LM Studio as `publisher/repo/<file>`. */
export function linkIntoLmStudio(args: {
  source: string
  repoId: string
  fileName?: string
  mmprojPath?: string | null
}): Promise<LmStudioLink> {
  return invoke<LmStudioLink>('link_model_into_lmstudio', {
    source: args.source,
    repoId: args.repoId,
    fileName: args.fileName ?? null,
    mmprojPath: args.mmprojPath ?? null,
  })
}

/** The key LM Studio lists a model at `path` by, once it has seen it. */
export function lmStudioModelKey(path: string): Promise<string | null> {
  return invoke<string | null>('lmstudio_model_key', { path })
}

/** Ollama could only take the model as a copy of `bytes` more. */
export class OllamaNeedsCopyError extends Error {
  constructor(readonly bytes: number) {
    super(`Ollama would need a copy of the model (${bytes} bytes)`)
    this.name = 'OllamaNeedsCopyError'
  }
}

const NEEDS_COPY = 'needs-copy:'

export interface OllamaLink {
  name: string
  copied: boolean
  size_bytes: number
}

/**
 * Makes a GGUF an Ollama model named `name`, linked (no copy). Throws
 * [OllamaNeedsCopyError] when only a copy would do and `allowCopy` is false.
 */
export async function linkIntoOllama(args: {
  source: string
  name: string
  host: string
  allowCopy?: boolean
}): Promise<OllamaLink> {
  try {
    return await invoke<OllamaLink>('link_gguf_into_ollama', {
      source: args.source,
      name: args.name,
      host: args.host,
      allowCopy: args.allowCopy ?? false,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message.startsWith(NEEDS_COPY)) {
      throw new OllamaNeedsCopyError(Number(message.slice(NEEDS_COPY.length)) || 0)
    }
    throw error instanceof Error ? error : new Error(message)
  }
}

/**
 * An Ollama model name for a Hub file: the repository's name and the
 * quantization, lower-cased (`Qwen3.6-35B-A3B-GGUF` + `UD-Q4_K_M` ->
 * `qwen3.6-35b-a3b-gguf:ud-q4_k_m`).
 */
export function ollamaModelName(repoOrModel: string, quant?: string | null): string {
  const clean = (s: string, max: number) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^[^a-z0-9]+/, '')
      .replace(/-+$/, '')
      .slice(0, max) || 'model'
  let base = clean(repoOrModel.split('/').pop() ?? repoOrModel, 80)
  if (!quant) return base
  const tag = clean(quant, 128)
  // A name that already ends in its quantization (one of Jane's models, named
  // after its file) does not repeat it: `jan-v3.5-4b:q4_k_xl`.
  for (const sep of ['-', '.', '_']) {
    if (base.endsWith(`${sep}${tag}`) && base.length > tag.length + 1) {
      base = base.slice(0, -(tag.length + 1))
      break
    }
  }
  return `${base}:${tag}`
}

/** The families the installed Splash serves; throws when it cannot say. */
export function splashFamilies(): Promise<string[]> {
  return invoke<string[]>('splash_families')
}

export interface SplashDraft {
  /** The family's DFlash2 draft repository. */
  repo: string
  /** What the Hugging Face cache still lacks of it. */
  missingBytes: number
}

/**
 * A Splash family's speed-up draft: how much of it is missing, or with
 * `fetch`, downloading it. Splash serving local files never downloads it.
 */
export function splashDraft(family: string, fetch: boolean): Promise<SplashDraft> {
  return invoke<SplashDraft>('splash_draft', { family, fetch })
}

/** Lets llama.cpp / MLX read a model the last lookup found. */
export function allowLocatedModel(path: string, mmprojPath?: string | null): Promise<void> {
  return invoke('allow_located_model', { path, mmprojPath: mmprojPath ?? null })
}

/**
 * Adds a located model to Jane's own engine under `id`, reading its files in
 * place (nothing copied; removing it from Jane later keeps the file).
 */
export async function importLocatedModel(args: {
  format: WeightFormat
  id: string
  name: string
  path: string
  mmprojPath?: string | null
}): Promise<void> {
  await allowLocatedModel(args.path, args.mmprojPath)
  const engine = EngineManager.instance().get(args.format === 'gguf' ? 'llamacpp' : 'mlx')
  if (!engine) {
    throw new Error(
      args.format === 'gguf' ? 'llama.cpp is not available' : 'MLX is not available on this machine'
    )
  }
  await engine.import(args.id, {
    modelPath: args.path,
    mmprojPath: args.mmprojPath ?? undefined,
    name: args.name,
  })
}
