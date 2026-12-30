import { create } from 'zustand'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { torCheckConnection } from '@janhq/tauri-plugin-torsearch-api'
import { runtimeHost, setRuntimeBaseUrl, useLocalRuntimes } from '@/hooks/useLocalRuntimes'
import { useModelProvider } from '@/hooks/useModelProvider'
import { baseUrlWithPort, localRuntimePort } from '@/lib/localRuntimes'

/** Tools Jane can detect and install; mirrors `core::local_tools::LocalTool`. */
export type LocalToolId = 'ollama' | 'lmstudio' | 'splash' | 'hf' | 'tor'
export const LOCAL_TOOL_IDS: LocalToolId[] = ['ollama', 'lmstudio', 'splash', 'hf', 'tor']

export interface LocalToolStatus {
  id: LocalToolId
  installed: boolean
  path: string | null
  version: string | null
  can_install: boolean
  /** The copy Jane installs and pins itself (Splash: `~/.jane/splash`). */
  managed: boolean
}

/** Thrown by `stop` when the runtime still answers after being stopped. */
export class RuntimeStillRunningError extends Error {
  constructor(readonly runtime: 'ollama' | 'lmstudio' | 'splash') {
    super(`${runtime} is still running after being stopped`)
    this.name = 'RuntimeStillRunningError'
  }
}

/** A Splash already answers on its address; Jane does not start a second one. */
export class SplashAlreadyServingError extends Error {
  constructor(readonly port: number) {
    super(`Splash is already serving a model on port ${port}`)
    this.name = 'SplashAlreadyServingError'
  }
}

/** Where `serveSplash` started Splash, and the port it left when that was taken. */
export interface SplashServeResult {
  port: number | null
  movedFrom?: number
}

export interface SplashServeOptions {
  /** Serve on this port as given, without checking or moving it. */
  port?: number
  /** Called as soon as Jane moves Splash's address, before Splash starts
   *  (which may still fail for another reason, e.g. an unknown model). */
  onPortMoved?: (from: number, to: number) => void
  /** A GGUF file or MLX folder on this machine, served in place
   *  (`--model-dir`); `model` then only names it (`owner/repo`). */
  modelDir?: string
  mmprojPath?: string | null
  /** What the progress shows the model as (default: `model`). */
  label?: string
  /** Size of the weights Splash downloads, for the progress bar. */
  totalBytes?: number
}

export interface ToolInstall {
  state: 'installing' | 'done' | 'error'
  /** Last lines of installer output, newest last. */
  log: string[]
  /** Percent parsed from a progress bar, when the installer draws one. */
  percent: number | null
  error?: string
}

interface LocalToolsState {
  tools: Partial<Record<LocalToolId, LocalToolStatus>>
  detecting: boolean
  detectedAt: number | null
  installs: Partial<Record<LocalToolId, ToolInstall>>
  detect: () => Promise<void>
  install: (id: LocalToolId) => Promise<void>
  start: (id: Exclude<LocalToolId, 'hf'>) => Promise<void>
  stop: (id: Exclude<LocalToolId, 'hf'>) => Promise<void>
  serveSplash: (model: string, options?: SplashServeOptions) => Promise<SplashServeResult>
}

const LOG_LINES = 6
const PERCENT_RE = /(\d{1,3}(?:\.\d+)?)\s?%/

export function percentFromLine(line: string): number | null {
  const m = line.match(PERCENT_RE)
  if (!m) return null
  const v = Number(m[1])
  return v >= 0 && v <= 100 ? v : null
}

let listening: Promise<unknown> | null = null
const startingTools = new Set<Exclude<LocalToolId, 'hf'>>()

function ensureListener(): Promise<unknown> {
  if (listening) return listening
  listening = listen<{ id: LocalToolId; line: string }>('local-tool-install', (e) => {
    const { id, line } = e.payload
    useLocalTools.setState((s) => {
      const cur = s.installs[id]
      if (!cur) return s
      const percent = percentFromLine(line)
      // A progress-bar redraw replaces the previous redraw instead of piling up.
      const prev = cur.log.at(-1)
      const log =
        percent != null && prev != null && percentFromLine(prev) != null
          ? [...cur.log.slice(0, -1), line]
          : [...cur.log, line].slice(-LOG_LINES)
      return {
        installs: { ...s.installs, [id]: { ...cur, log, percent: percent ?? cur.percent } },
      }
    })
  }).catch(() => {
    listening = null
  })
  return listening
}

/** Waits until a just-started runtime answers its API, up to `ms`. */
async function waitForRuntime(id: 'ollama' | 'lmstudio' | 'splash', ms = 30_000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    await useLocalRuntimes.getState().refresh(id)
    if (useLocalRuntimes.getState().runtimes[id].running) return
    await new Promise((r) => setTimeout(r, 2000))
  }
}

export const useLocalTools = create<LocalToolsState>()((set, get) => ({
  tools: {},
  detecting: false,
  detectedAt: null,
  installs: {},

  detect: async () => {
    set({ detecting: true })
    try {
      const list = await invoke<LocalToolStatus[]>('detect_local_tools')
      set({
        tools: Object.fromEntries(list.map((t) => [t.id, t])),
        detectedAt: Date.now(),
      })
    } catch (error) {
      console.warn('detect_local_tools failed', error)
    } finally {
      set({ detecting: false })
    }
  },

  install: async (id) => {
    if (get().installs[id]?.state === 'installing') return
    console.info(`[local-tools] install ${id}: start`)
    set((s) => ({
      installs: { ...s.installs, [id]: { state: 'installing', log: [], percent: null } },
    }))
    try {
      await ensureListener()
      await invoke('install_local_tool', { tool: id })
      await get().detect()
      // An installer can exit cleanly without leaving the tool behind (e.g. it
      // wrote somewhere Jane does not look); say so instead of going quiet.
      if (!get().tools[id]?.installed) {
        throw new Error('The installer finished, but the tool was not found afterwards.')
      }
      // Splash's installer puts the official release in Jane's own folder;
      // anything else found means Jane would keep using another Splash.
      if (id === 'splash' && !get().tools.splash?.managed) {
        throw new Error('The installer finished, but the Splash it installed was not found afterwards.')
      }
      console.info(`[local-tools] install ${id}: done`)
      set((s) => ({
        installs: { ...s.installs, [id]: { ...s.installs[id]!, state: 'done', percent: 100 } },
      }))
      // Splash serves nothing until a model is picked, so there is no server to wait for.
      // Tor is started on demand or from Settings -> Tor / Deep Web.
      if (id !== 'hf' && id !== 'splash' && id !== 'tor') await waitForRuntime(id)
    } catch (error) {
      console.error(`[local-tools] install ${id}: failed`, error)
      set((s) => ({
        installs: {
          ...s.installs,
          [id]: {
            ...s.installs[id]!,
            state: 'error',
            error: error instanceof Error ? error.message : String(error),
          },
        },
      }))
    }
  },

  start: async (id) => {
    if (startingTools.has(id)) return
    startingTools.add(id)
    try {
      // LM Studio starts on the port its server last used unless told; start
      // it where Jane's provider looks for it.
      const port = id === 'lmstudio' ? localRuntimePort(runtimeHost('lmstudio')) : null
      await invoke('start_local_tool', { tool: id, port })
      if (id === 'tor') {
        const until = Date.now() + 20_000
        while (Date.now() < until) {
          const st = await torCheckConnection().catch(() => null)
          if (st?.connected) return
          await new Promise((r) => setTimeout(r, 1000))
        }
        return
      }
      await waitForRuntime(id, 20_000)
    } finally {
      startingTools.delete(id)
    }
  },

  stop: async (id) => {
    if (startingTools.has(id)) return
    startingTools.add(id)
    try {
      await invoke('stop_local_tool', { tool: id })
      if (id === 'tor') {
        return
      }
      // The processes are gone; confirm the API went quiet too (it may be a
      // different server on the same address, which Jane did not stop).
      const until = Date.now() + 10_000
      while (Date.now() < until) {
        await useLocalRuntimes.getState().refresh(id)
        if (!useLocalRuntimes.getState().runtimes[id].running) return
        await new Promise((r) => setTimeout(r, 1000))
      }
      throw new RuntimeStillRunningError(id)
    } finally {
      startingTools.delete(id)
    }
  },

  serveSplash: async (
    model,
    { port, onPortMoved, modelDir, mmprojPath, label, totalBytes } = {}
  ) => {
    if (startingTools.has('splash')) return { port: port ?? null }
    startingTools.add('splash')
    try {
      // `splash serve` binds 8000 unless told; serve where Jane's Splash
      // provider looks for it.
      let servePort = port ?? localRuntimePort(runtimeHost('splash'))
      let movedFrom: number | undefined
      if (port === undefined && servePort !== null) {
        // A Splash already on that address: starting another would hold a
        // second model's weights in memory. The user stops it first.
        await useLocalRuntimes.getState().refresh('splash')
        if (useLocalRuntimes.getState().runtimes.splash.running) {
          throw new SplashAlreadyServingError(servePort)
        }
        // Something else (often a Docker container: 8000 is also the port of
        // Django, uvicorn and vLLM) holds it: move Jane's Splash address to
        // the next free port, so the chat requests follow the server.
        const free = await invoke<number>('find_free_local_port', { preferred: servePort })
        if (free !== servePort) {
          const baseUrl =
            useModelProvider.getState().getProviderByName('splash')?.base_url ??
            `${runtimeHost('splash')}/v1`
          setRuntimeBaseUrl('splash', baseUrlWithPort(baseUrl, free))
          movedFrom = servePort
          servePort = free
          onPortMoved?.(movedFrom, free)
        }
      }
      await invoke('serve_splash_model', {
        model,
        port: servePort,
        modelDir: modelDir ?? null,
        mmprojPath: mmprojPath ?? null,
      })
      // Splash may first download the model (many minutes for a big one):
      // a job follows the start with a progress bar until Splash serves.
      const tracking = useLocalRuntimes.getState().trackSplashStart({
        model,
        label: label ?? model,
        port: servePort ?? 8000,
        repoId: modelDir ? undefined : model.split(':')[0],
        totalBytes,
      })
      // A model on this machine only loads: wait a little, so the caller can
      // open it right away.
      if (modelDir) {
        await Promise.race([tracking, new Promise((r) => setTimeout(r, 60_000))])
      }
      return { port: servePort, movedFrom }
    } finally {
      startingTools.delete('splash')
    }
  },
}))
