import { create } from 'zustand'
import {
  downloadLmStudioModel,
  hostFromBaseUrl,
  probeRuntime,
  pullOllamaModel,
  type DownloadProgress,
  type LocalRuntimeId,
  type LocalRuntimeModel,
} from '@/lib/localRuntimes'
import { useModelProvider } from '@/hooks/useModelProvider'

export interface RuntimeState {
  running: boolean
  version?: string
  models: LocalRuntimeModel[]
  checkedAt: number | null
  error?: string
  /** Consecutive failed probes; models are only dropped after two. */
  failures: number
}

export interface DownloadJob {
  key: string
  runtime: LocalRuntimeId
  label: string
  progress: DownloadProgress | null
  state: 'running' | 'done' | 'error' | 'cancelled'
  error?: string
  startedAt: number
}

interface LocalRuntimesState {
  runtimes: Record<LocalRuntimeId, RuntimeState>
  jobs: Record<string, DownloadJob>
  refresh: (id?: LocalRuntimeId) => Promise<void>
  startDownload: (
    runtime: LocalRuntimeId,
    request: { model: string; quantization?: string; label: string }
  ) => Promise<void>
  cancelDownload: (key: string) => void
  dismissJob: (key: string) => void
}

const emptyRuntime = (): RuntimeState => ({
  running: false,
  models: [],
  checkedAt: null,
  failures: 0,
})

const controllers = new Map<string, AbortController>()
const dismissTimers = new Map<string, ReturnType<typeof setTimeout>>()
const refreshSeq: Record<LocalRuntimeId, number> = { ollama: 0, lmstudio: 0, splash: 0 }

function clearDismissTimer(key: string) {
  const t = dismissTimers.get(key)
  if (t) {
    clearTimeout(t)
    dismissTimers.delete(key)
  }
}

export function runtimeHost(id: LocalRuntimeId) {
  const provider = useModelProvider.getState().getProviderByName(id)
  return hostFromBaseUrl(provider?.base_url, id)
}

/**
 * Points Jane's provider for a runtime at another address. The address lives
 * twice (`base_url`, which requests use, and the Base URL setting the
 * provider page shows); both move together.
 */
export function setRuntimeBaseUrl(id: LocalRuntimeId, baseUrl: string) {
  const store = useModelProvider.getState()
  const provider = store.getProviderByName(id)
  if (!provider) return
  const settings = provider.settings?.map((s) =>
    s.key === 'base-url'
      ? { ...s, controller_props: { ...s.controller_props, value: baseUrl } }
      : s
  )
  store.updateProvider(id, { base_url: baseUrl, ...(settings ? { settings } : {}) })
}

/** Mirror what the runtime has on disk into its provider's model list. */
function syncProviderModels(id: LocalRuntimeId, models: LocalRuntimeModel[]) {
  const store = useModelProvider.getState()
  const provider = store.getProviderByName(id)
  if (!provider) return
  const existing = new Map(provider.models.map((m) => [m.id, m]))
  const next = models.map((m) => {
    const prev = existing.get(m.id)
    return {
      ...(prev ?? {}),
      id: m.id,
      model: m.id,
      name: m.displayName,
      displayName: m.displayName,
      version: '1.0',
      embedding: m.embedding,
      capabilities: m.embedding
        ? ['embeddings']
        : (m.capabilities ?? prev?.capabilities ?? ['completion']),
    } as Model
  })
  const same =
    next.length === provider.models.length &&
    next.every(
      (m, i) =>
        provider.models[i]?.id === m.id &&
        (provider.models[i]?.capabilities ?? []).join() === (m.capabilities ?? []).join()
    )
  if (!same) store.updateProvider(id, { models: next })
}

/** A download job's progress in percent (100 once done without a size). */
export function jobPercent(job: DownloadJob): number {
  const p = job.progress
  if (!p || !p.totalBytes) return job.state === 'done' ? 100 : 0
  return Math.min(100, (p.completedBytes / p.totalBytes) * 100)
}

/** How long a finished or cancelled download stays listed. */
const FINISHED_JOB_MS = 2500

export const useLocalRuntimes = create<LocalRuntimesState>()((set, get) => ({
  runtimes: { ollama: emptyRuntime(), lmstudio: emptyRuntime(), splash: emptyRuntime() },
  jobs: {},

  refresh: async (id) => {
    const ids: LocalRuntimeId[] = id ? [id] : ['ollama', 'lmstudio', 'splash']
    await Promise.all(
      ids.map(async (rid) => {
        const seq = ++refreshSeq[rid]
        const probe = await probeRuntime(rid, runtimeHost(rid))
        if (seq !== refreshSeq[rid]) return
        const prev = get().runtimes[rid]
        const failures = probe.running ? 0 : prev.failures + 1
        const keepOld = !probe.running && failures < 2
        const models = keepOld ? prev.models : probe.models
        set((state) => ({
          runtimes: {
            ...state.runtimes,
            [rid]: {
              running: probe.running,
              version: probe.version ?? (keepOld ? prev.version : undefined),
              models,
              checkedAt: Date.now(),
              error: probe.error,
              failures,
            },
          },
        }))
        if (!keepOld) syncProviderModels(rid, models)
      })
    )
  },

  startDownload: async (runtime, { model, quantization, label }) => {
    const key = `${runtime}::${model}::${quantization ?? ''}`
    if (get().jobs[key]?.state === 'running') return
    clearDismissTimer(key)
    const startedAt = Date.now()
    const controller = new AbortController()
    controllers.set(key, controller)
    const update = (patch: Partial<DownloadJob>) =>
      set((state) => {
        const existing = state.jobs[key]
        if (!existing || existing.startedAt !== startedAt) return state
        return {
          jobs: { ...state.jobs, [key]: { ...existing, ...patch } },
        }
      })
    const scheduleDismiss = () => {
      clearDismissTimer(key)
      const timer = setTimeout(() => {
        dismissTimers.delete(key)
        const current = get().jobs[key]
        if (current && current.startedAt === startedAt) {
          get().dismissJob(key)
        }
      }, FINISHED_JOB_MS)
      dismissTimers.set(key, timer)
    }
    set((state) => ({
      jobs: {
        ...state.jobs,
        [key]: {
          key,
          runtime,
          label,
          progress: null,
          state: 'running',
          startedAt,
        },
      },
    }))
    const onProgress = (progress: DownloadProgress) => update({ progress })
    try {
      const host = runtimeHost(runtime)
      if (runtime === 'ollama') {
        await pullOllamaModel(model, onProgress, controller.signal, host)
      } else {
        await downloadLmStudioModel(
          model,
          quantization,
          onProgress,
          controller.signal,
          host
        )
      }
      update({ state: 'done' })
      await get().refresh(runtime)
      // A finished download is in the runtime's model list now; the row only
      // needs to confirm that briefly, then get out of the way.
      scheduleDismiss()
    } catch (error) {
      if (controller.signal.aborted) {
        update({ state: 'cancelled' })
        scheduleDismiss()
      } else {
        update({
          state: 'error',
          error: error instanceof Error ? error.message : String(error),
        })
      }
    } finally {
      if (controllers.get(key) === controller) {
        controllers.delete(key)
      }
    }
  },

  cancelDownload: (key) => {
    controllers.get(key)?.abort()
  },

  dismissJob: (key) => {
    clearDismissTimer(key)
    set((state) => {
      const jobs = { ...state.jobs }
      delete jobs[key]
      return { jobs }
    })
  },
}))

/** Size on disk of a model a runtime serves, if it reported one. */
export function runtimeModelBytes(
  provider: string,
  modelId: string
): number | null {
  if (provider !== 'ollama' && provider !== 'lmstudio' && provider !== 'splash') return null
  const model = useLocalRuntimes
    .getState()
    .runtimes[provider].models.find((m) => m.id === modelId)
  return model?.sizeBytes ?? null
}
