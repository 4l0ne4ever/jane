import { useEffect } from 'react'
import { create } from 'zustand'
import {
  janeModelFiles,
  locateModelCopies,
  type JaneModelFiles,
  type LocateRequest,
  type ModelCopy,
} from '@/lib/engineLinks'

/**
 * What a lookup's answer depends on: the size and SHA-256 too, since a lookup
 * made before the Hub listed them cannot recognise a copy by its bytes.
 */
export function copiesKey(req: LocateRequest): string {
  return `${req.repoId}|${req.format}|${req.fileName ?? ''}|${req.sizeBytes ?? ''}|${req.sha256 ?? ''}`
}

interface ModelCopiesState {
  /** Copies by [copiesKey]; undefined until looked up. */
  copies: Record<string, ModelCopy[] | undefined>
  /** Jane's own models' files by `engine|id`; null when Jane has no such model. */
  jane: Record<string, JaneModelFiles | null | undefined>
  load: (req: LocateRequest, force?: boolean) => Promise<ModelCopy[]>
  loadJane: (engine: 'llamacpp' | 'mlx', id: string, force?: boolean) => Promise<JaneModelFiles | null>
  /** Forget what is known about a model after it was added somewhere. */
  invalidate: (req?: LocateRequest) => void
}

const pending = new Map<string, Promise<unknown>>()

export const useModelCopies = create<ModelCopiesState>()((set, get) => ({
  copies: {},
  jane: {},
  load: async (req, force) => {
    const key = copiesKey(req)
    const known = get().copies[key]
    if (known && !force) return known
    const running = pending.get(key) as Promise<ModelCopy[]> | undefined
    if (running && !force) return running
    const job = locateModelCopies(req)
      .catch((error) => {
        console.warn('[engines] model lookup failed:', error)
        return [] as ModelCopy[]
      })
      .then((copies) => {
        set((s) => ({ copies: { ...s.copies, [key]: copies } }))
        return copies
      })
      .finally(() => pending.delete(key))
    pending.set(key, job)
    return job
  },
  loadJane: async (engine, id, force) => {
    const key = `${engine}|${id}`
    const known = get().jane[key]
    if (known !== undefined && !force) return known
    const files = await janeModelFiles(engine, id).catch(() => null)
    set((s) => ({ jane: { ...s.jane, [key]: files } }))
    return files
  },
  invalidate: (req) =>
    set((s) => {
      if (!req) return { copies: {}, jane: {} }
      const copies = { ...s.copies }
      delete copies[copiesKey(req)]
      return { copies, jane: {} }
    }),
}))

/** Copies of `req` on this machine; null while looking. */
export function useLocatedCopies(req: LocateRequest | null): ModelCopy[] | null {
  const key = req ? copiesKey(req) : null
  const copies = useModelCopies((s) => (key ? s.copies[key] : undefined))
  const load = useModelCopies((s) => s.load)
  useEffect(() => {
    if (req && copies === undefined) void load(req)
    // req is rebuilt each render; its key says when it changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, copies, load])
  return copies ?? null
}

/** The files of one of Jane's own models, when Jane has it; null otherwise. */
export function useJaneCopy(engine: 'llamacpp' | 'mlx', id: string | null): JaneModelFiles | null {
  const key = id ? `${engine}|${id}` : null
  const files = useModelCopies((s) => (key ? s.jane[key] : undefined))
  const loadJane = useModelCopies((s) => s.loadJane)
  useEffect(() => {
    if (id && files === undefined) void loadJane(engine, id)
  }, [engine, id, files, loadJane])
  return files ?? null
}
