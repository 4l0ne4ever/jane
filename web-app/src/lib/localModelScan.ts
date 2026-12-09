/**
 * Models already on this machine (see `core::local_tools::scan`), and adding
 * them to Jane without downloading them again: llama.cpp and MLX both import
 * a local file/folder by reference, so nothing is copied and removing the
 * model from Jane later leaves the original where it was.
 */
import { invoke } from '@tauri-apps/api/core'
import { EngineManager } from '@janhq/core'
import { create } from 'zustand'

export type FoundSource = 'huggingface' | 'lmstudio' | 'jan' | 'ollama' | 'gpt4all' | 'folder'

export interface FoundModel {
  format: 'gguf' | 'mlx'
  source: FoundSource
  name: string
  /** The .gguf file (first part of a split model) or the MLX folder. */
  path: string
  mmproj_path: string | null
  size_bytes: number
  already_imported: boolean
}

export interface LocalModelScan {
  models: FoundModel[]
  /** The scan ran out of time/entries before searching everywhere. */
  truncated: boolean
}

export function scanLocalModels(extraDirs: string[] = []): Promise<LocalModelScan> {
  return invoke<LocalModelScan>('scan_local_models', { extraDirs })
}

/** Characters a llama.cpp / MLX model id may hold (see the engines' import). */
const ID_UNSAFE = /[^a-zA-Z0-9_.-]+/g

/**
 * A valid, unused model id for `name`: `/`, `:` and spaces become `-`, and a
 * numeric suffix keeps it apart from ids in `taken` (which it is added to).
 */
export function suggestModelId(name: string, taken: Set<string>): string {
  const base =
    name
      .replace(ID_UNSAFE, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^[-.]+|[-.]+$/g, '')
      .slice(0, 96) || 'model'
  let id = base
  for (let n = 2; taken.has(id.toLowerCase()); n++) id = `${base}-${n}`
  taken.add(id.toLowerCase())
  return id
}

/** Adds one found model to Jane under `id`, referencing its files in place. */
export async function addFoundModel(model: FoundModel, id: string): Promise<void> {
  // The engines check the files through Jane's read-only file commands, which
  // refuse paths outside the data folder until the user hands them over; Rust
  // grants exactly what its last scan found.
  await invoke('allow_found_model', {
    path: model.path,
    mmprojPath: model.mmproj_path ?? null,
  })
  const engine = EngineManager.instance().get(model.format === 'gguf' ? 'llamacpp' : 'mlx')
  if (!engine) {
    throw new Error(
      model.format === 'gguf' ? 'llama.cpp is not available' : 'MLX is not available on this machine'
    )
  }
  await engine.import(id, {
    modelPath: model.path,
    mmprojPath: model.mmproj_path ?? undefined,
    name: model.name,
  })
}

interface LocalModelScanState {
  scanning: boolean
  result: LocalModelScan | null
  error: string | null
  /** Folders the user added to the search, kept for rescans this session. */
  extraDirs: string[]
  /** Found models the user unticked (by path). Everything else new is
   *  selected, so a model a rescan finds starts ticked and an untick
   *  survives leaving the page. */
  unticked: string[]
  setUnticked: (paths: string[]) => void
  scan: (extraDir?: string) => Promise<void>
}

let scanSeq = 0

/** Last scan result, shared by the pages that show it (kept for the session). */
export const useLocalModelScan = create<LocalModelScanState>()((set, get) => ({
  scanning: false,
  result: null,
  error: null,
  extraDirs: [],
  unticked: [],
  setUnticked: (unticked) => set({ unticked }),
  scan: async (extraDir) => {
    const extraDirs =
      extraDir && !get().extraDirs.includes(extraDir)
        ? [...get().extraDirs, extraDir]
        : get().extraDirs
    const seq = ++scanSeq
    set({ scanning: true, error: null, extraDirs })
    try {
      const result = await scanLocalModels(extraDirs)
      if (seq === scanSeq) set({ result })
    } catch (error) {
      if (seq === scanSeq) set({ error: error instanceof Error ? error.message : String(error) })
    } finally {
      if (seq === scanSeq) set({ scanning: false })
    }
  },
}))
