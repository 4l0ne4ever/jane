/**
 * What getting one model file onto one engine takes, decided once so the Hub
 * and My models agree: nothing (it is there), a link to a copy already on
 * this machine (no space), or a download. Never a second copy of a file the
 * machine already holds.
 */
import type { CopyStore, JaneModelFiles, ModelCopy } from '@/lib/engineLinks'
import { BUILT_IN_ENGINES, type EngineBlock, type EngineId } from '@/lib/modelEngines'

/** Where the bytes a link would use live. */
export type SourceStore = CopyStore

export interface LinkSource {
  from: SourceStore
  path: string
  mmprojPath?: string | null
  sizeBytes: number
}

export type VariantPlan =
  /** The engine cannot run this model. */
  | { kind: 'blocked'; block: EngineBlock }
  /** The engine (a separate app) is not installed. */
  | { kind: 'needsInstall' }
  /** The engine has it: chat with `modelId`. */
  | { kind: 'ready'; modelId: string | null; path?: string }
  /** A copy is on this machine: the engine gets it without a download or copy. */
  | { kind: 'link'; source: LinkSource }
  /** Nowhere on this machine: download `bytes` with the engine. */
  | { kind: 'download'; bytes: number | null }

export interface PlanInput {
  engine: EngineId
  block: EngineBlock | null
  /** For a separate app: whether it is installed. */
  installed: boolean
  /** The id the engine already lists the model under, if it does. */
  engineModelId: string | null
  /** The model among Jane's own (llama.cpp / MLX), when it is. */
  janeCopy: JaneModelFiles | null
  /** Copies elsewhere on this machine. */
  copies: readonly ModelCopy[]
  sizeBytes: number | null
}

/** Which copy each engine prefers to link from, best first. */
const SOURCE_ORDER: Record<EngineId, readonly SourceStore[]> = {
  // Jane's engines import a copy found elsewhere in place.
  llamacpp: ['huggingface', 'lmstudio', 'ollama'],
  mlx: ['huggingface', 'lmstudio'],
  // Separate apps link Jane's own copy first: it is the one Jane manages.
  // Its own blob last: a pulled layer no model uses yet becomes one as is.
  ollama: ['jane', 'huggingface', 'lmstudio', 'ollama'],
  lmstudio: ['jane', 'huggingface', 'ollama'],
  splash: ['jane', 'huggingface', 'lmstudio', 'ollama'],
}

export function planVariant(input: PlanInput): VariantPlan {
  const { engine } = input
  if (input.block) return { kind: 'blocked', block: input.block }
  const builtIn = BUILT_IN_ENGINES.includes(engine)
  if (!builtIn && !input.installed) return { kind: 'needsInstall' }
  if (input.engineModelId !== null) return { kind: 'ready', modelId: input.engineModelId }
  // The same bytes among Jane's own models, saved under another id.
  const janeFound = input.copies.find((c) => c.store === 'jane')
  if (engine === 'llamacpp' && janeFound?.model_id) {
    return { kind: 'ready', modelId: janeFound.model_id }
  }
  // A file in the engine's own store is the engine's, even when its list
  // does not name it yet (LM Studio lists it by a key it picks; Ollama keeps
  // a pulled blob until a model uses it).
  const own = input.copies.find((c) => c.store === engine)
  if (own && engine === 'lmstudio') return { kind: 'ready', modelId: null, path: own.path }

  for (const from of SOURCE_ORDER[engine]) {
    if (from === 'jane') {
      if (!input.janeCopy && janeFound) {
        return {
          kind: 'link',
          source: { from: 'jane', path: janeFound.path, sizeBytes: janeFound.size_bytes },
        }
      }
      if (input.janeCopy) {
        return {
          kind: 'link',
          source: {
            from: 'jane',
            path: input.janeCopy.path,
            mmprojPath: input.janeCopy.mmproj_path,
            sizeBytes: input.janeCopy.size_bytes,
          },
        }
      }
      continue
    }
    const copy = input.copies.find((c) => c.store === from)
    if (copy) {
      return { kind: 'link', source: { from, path: copy.path, sizeBytes: copy.size_bytes } }
    }
  }
  return { kind: 'download', bytes: input.sizeBytes }
}
