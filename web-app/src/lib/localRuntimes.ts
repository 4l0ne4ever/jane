/**
 * Clients for the local model runtimes Jane can sit on top of: Ollama and
 * LM Studio. Both expose an OpenAI-compatible `/v1` surface (used for chat
 * through the regular provider path) plus a native API that this module uses
 * for discovery, search and downloads.
 *
 *   Ollama     GET /api/tags, GET /api/version, POST /api/pull (ndjson stream)
 *   LM Studio  GET /api/v1/models, POST /api/v1/models/download,
 *              GET /api/v1/models/download/status/:job_id
 */
import { invoke } from '@tauri-apps/api/core'
import { fetch as fetchTauri } from '@tauri-apps/plugin-http'
import { archFromHeader, type GgufArch } from '@/lib/ggufMetadata'

/** The official Splash release Jane installs; mirrors `SPLASH_VERSION` in Rust. */
export const SPLASH_VERSION = '1.9.3'

/** Whether `version` (e.g. "1.7.8") is older than the release Jane installs. */
export function splashIsOutdated(version: string | null | undefined): boolean {
  const parts = (v: string) => v.split(/[.-]/).slice(0, 3).map((n) => Number.parseInt(n, 10) || 0)
  if (!version) return false
  const have = parts(version)
  const want = parts(SPLASH_VERSION)
  for (let i = 0; i < 3; i++) {
    if (have[i] !== want[i]) return have[i] < want[i]
  }
  return false
}

export type LocalRuntimeId = 'ollama' | 'lmstudio' | 'splash'

export interface LocalRuntimeInfo {
  id: LocalRuntimeId
  name: string
  /** Native API root, no trailing slash. */
  defaultHost: string
  installUrl: string
}

export const LOCAL_RUNTIMES: Record<LocalRuntimeId, LocalRuntimeInfo> = {
  ollama: {
    id: 'ollama',
    name: 'Ollama',
    defaultHost: 'http://localhost:11434',
    installUrl: 'https://ollama.com/download',
  },
  lmstudio: {
    id: 'lmstudio',
    name: 'LM Studio',
    defaultHost: 'http://localhost:1234',
    installUrl: 'https://lmstudio.ai/download',
  },
  splash: {
    id: 'splash',
    name: 'Splash',
    defaultHost: 'http://127.0.0.1:8000',
    installUrl: `https://github.com/incoai/splash/releases/tag/${SPLASH_VERSION}`,
  },
}

export interface LocalRuntimeModel {
  /** The id the runtime's OpenAI-compatible endpoint accepts. */
  id: string
  displayName: string
  sizeBytes: number | null
  parameterSize?: string
  quantization?: string
  format?: string
  embedding?: boolean
  loaded?: boolean
  /** Jane's capability names ('tools', 'vision', 'reasoning'), when known. */
  capabilities?: string[]
  /** Context window the runtime serves this model with, when it says. */
  contextLength?: number
}

/**
 * Weight format of a model a runtime lists, so speed estimates only compare
 * engines that can load it. Ollama only runs GGUF; LM Studio reports `gguf`,
 * or `safetensors` for its MLX models; Splash ids name their repo
 * (`...-GGUF:Q4_K_M`, `mlx-community/...`).
 */
export function runtimeModelWeightFormat(
  runtime: LocalRuntimeId,
  model: Pick<LocalRuntimeModel, 'id' | 'format'>
): 'gguf' | 'mlx' | 'any' {
  const format = model.format?.toLowerCase()
  if (format === 'gguf') return 'gguf'
  if (format === 'mlx' || (runtime === 'lmstudio' && format === 'safetensors')) return 'mlx'
  if (runtime === 'ollama') return 'gguf'
  if (/gguf/i.test(model.id)) return 'gguf'
  if (/(^|[/_-])mlx([/_-]|$)/i.test(model.id)) return 'mlx'
  return 'any'
}

export interface RuntimeProbe {
  running: boolean
  version?: string
  models: LocalRuntimeModel[]
  error?: string
}

export interface DownloadProgress {
  status: string
  completedBytes: number
  totalBytes: number
  bytesPerSecond?: number
}

/** The host the runtime's native API lives on, from its provider base URL. */
export function hostFromBaseUrl(baseUrl: string | undefined, id: LocalRuntimeId) {
  if (!baseUrl) return LOCAL_RUNTIMES[id].defaultHost
  return baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')
}

/**
 * The port of a runtime Jane talks to on this machine, from its provider's
 * address; null for a remote address (Jane does not start that one) or when
 * the address names no port.
 */
export function localRuntimePort(host: string): number | null {
  try {
    const url = new URL(host)
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return null
    const port = Number(url.port)
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null
  } catch {
    return null
  }
}

/** `baseUrl` with its port replaced, path kept (`http://h:8000/v1` -> `http://h:8001/v1`). */
export function baseUrlWithPort(baseUrl: string, port: number): string {
  const url = new URL(baseUrl)
  url.port = String(port)
  const text = url.toString()
  // URL adds a slash to a bare origin; keep the address as the user wrote it.
  return baseUrl.endsWith('/') ? text : text.replace(/\/$/, '')
}

// Ollama rejects browser origins it does not know; tauri:// is on its default
// allow list, so name it explicitly the way the provider path already does.
const LOCAL_HEADERS = { Origin: 'tauri://localhost' }

function localFetch(url: string, init: RequestInit = {}, timeoutMs = 4000) {
  const controller = new AbortController()
  const outer = init.signal
  if (outer?.aborted) {
    controller.abort()
  }
  const onAbort = () => controller.abort()
  outer?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  return fetchTauri(url, {
    ...init,
    headers: { ...LOCAL_HEADERS, ...(init.headers ?? {}) },
    signal: controller.signal,
  }).finally(() => {
    clearTimeout(timer)
    outer?.removeEventListener('abort', onAbort)
  })
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function errorMessage(error: unknown) {
  if (error instanceof Error) return error.message
  return String(error)
}

/* ------------------------------------------------------------------ */
/* Discovery                                                          */
/* ------------------------------------------------------------------ */

interface OllamaTag {
  name: string
  model?: string
  size?: number
  details?: {
    format?: string
    family?: string
    families?: string[] | null
    parameter_size?: string
    quantization_level?: string
  }
}

async function probeOllama(host: string): Promise<RuntimeProbe> {
  const [tagsRes, versionRes] = await Promise.all([
    localFetch(`${host}/api/tags`),
    localFetch(`${host}/api/version`).catch(() => null),
  ])
  if (!tagsRes.ok) throw new Error(`HTTP ${tagsRes.status}`)
  const tags = (await tagsRes.json()) as { models?: OllamaTag[] }
  const version = versionRes?.ok
    ? ((await versionRes.json()) as { version?: string }).version
    : undefined
  const models = (tags.models ?? []).map<LocalRuntimeModel>((m) => {
    const families = m.details?.families ?? []
    const family = m.details?.family ?? ''
    return {
      id: m.model || m.name,
      displayName: m.name,
      sizeBytes: typeof m.size === 'number' ? m.size : null,
      parameterSize: m.details?.parameter_size,
      quantization: m.details?.quantization_level,
      format: m.details?.format,
      embedding: /bert|embed/i.test([family, ...families, m.name].join(' ')),
    }
  })
  // What each model can do (tool calls, images, thinking) is only in
  // /api/show; without it Jane would never offer tools to Ollama models.
  // Limit concurrency so large model libraries do not saturate Ollama's server.
  const SHOW_CONCURRENCY = 4
  for (let i = 0; i < models.length; i += SHOW_CONCURRENCY) {
    await Promise.all(
      models.slice(i, i + SHOW_CONCURRENCY).map(async (m) => {
        const show = await fetchOllamaShow(m.id, host)
        if (!show) return
        m.capabilities = show.capabilities
        if (show.capabilities.includes('embeddings')) m.embedding = true
      })
    )
  }
  return { running: true, version, models }
}

interface LmStudioModel {
  type?: 'llm' | 'embedding' | 'decision'
  key: string
  display_name?: string
  size_bytes?: number
  params_string?: string | null
  format?: string | null
  quantization?: { name?: string | null } | null
  loaded_instances?: { config?: { context_length?: number } }[]
  max_context_length?: number
  capabilities?: string[] | { vision?: boolean; trained_for_tool_use?: boolean; reasoning?: unknown }
}

/** LM Studio runs tool calls for every LLM (natively or through its default
 *  prompt), so tools are always on; vision and reasoning come from the model. */
function lmStudioCapabilities(m: LmStudioModel): string[] {
  if (m.type === 'embedding') return ['embeddings']
  const caps = new Set(['completion', 'tools'])
  const c = m.capabilities
  if (Array.isArray(c)) {
    if (c.includes('vision')) caps.add('vision')
    if (c.includes('reasoning')) caps.add('reasoning')
  } else if (c) {
    if (c.vision) caps.add('vision')
    if (c.reasoning) caps.add('reasoning')
  }
  return [...caps]
}

async function probeLmStudio(host: string): Promise<RuntimeProbe> {
  const res = await localFetch(`${host}/api/v1/models`)
  if (res.ok) {
    const data = (await res.json()) as { models?: LmStudioModel[] }
    const models = (data.models ?? [])
      .filter((m) => m.type !== 'decision')
      .map<LocalRuntimeModel>((m) => ({
        id: m.key,
        displayName: m.display_name || m.key,
        sizeBytes: typeof m.size_bytes === 'number' ? m.size_bytes : null,
        parameterSize: m.params_string ?? undefined,
        quantization: m.quantization?.name ?? undefined,
        format: m.format ?? undefined,
        embedding: m.type === 'embedding',
        loaded: (m.loaded_instances?.length ?? 0) > 0,
        capabilities: lmStudioCapabilities(m),
        contextLength:
          m.loaded_instances?.[0]?.config?.context_length ?? m.max_context_length ?? undefined,
      }))
    return { running: true, models }
  }
  // LM Studio before 0.4 has no v1 native API; the OpenAI surface still lists
  // what is downloaded, just without sizes.
  const legacy = await localFetch(`${host}/v1/models`)
  if (!legacy.ok) throw new Error(`HTTP ${legacy.status}`)
  const data = (await legacy.json()) as { data?: { id: string }[] }
  return {
    running: true,
    models: (data.data ?? []).map((m) => ({
      id: m.id,
      displayName: m.id,
      sizeBytes: null,
      embedding: /embed/i.test(m.id),
    })),
  }
}

interface SplashModelEntry {
  id: string
  context_length?: number
  max_context_length?: number
  context_window?: number
  input_modalities?: string[]
  reasoning?: { thinks?: boolean | null; efforts?: string[] }
}

async function probeSplash(host: string): Promise<RuntimeProbe> {
  const [modelsRes, statusRes] = await Promise.all([
    localFetch(`${host}/v1/models`),
    localFetch(`${host}/status`).catch(() => null),
  ])
  if (!modelsRes.ok) throw new Error(`HTTP ${modelsRes.status}`)
  const data = (await modelsRes.json()) as { data?: SplashModelEntry[] }
  let version: string | undefined
  if (statusRes?.ok) {
    const st = (await statusRes.json().catch(() => null)) as { version?: string } | null
    if (typeof st?.version === 'string') version = st.version
  }
  const models = (data.data ?? []).map<LocalRuntimeModel>((m) => {
    const caps = new Set(['completion', 'tools'])
    if (m.input_modalities?.some((mod) => /image|vision/i.test(mod))) {
      caps.add('vision')
    }
    if (m.reasoning?.thinks || (m.reasoning?.efforts?.length ?? 0) > 0 || /qwen|flint|inkling|r1|think/i.test(m.id)) {
      caps.add('reasoning')
    }
    return {
      id: m.id,
      displayName: m.id,
      sizeBytes: null,
      loaded: true,
      embedding: /embed/i.test(m.id),
      capabilities: [...caps],
      contextLength: m.context_length ?? m.max_context_length ?? m.context_window ?? undefined,
    }
  })
  return { running: true, version, models }
}

/** Releases Splash's loaded weights & prefix cache back to macOS unified memory. */
export async function releaseSplashMemory(
  host = LOCAL_RUNTIMES.splash.defaultHost
): Promise<void> {
  const res = await localFetch(`${host}/v1/memory/release`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  }, 10_000)
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(text || `Splash refused memory release (HTTP ${res.status})`)
  }
}

/** Unloads a loaded Ollama model from memory (keep_alive: 0) without deleting its files. */
export async function unloadOllamaModel(
  model: string,
  host = LOCAL_RUNTIMES.ollama.defaultHost
): Promise<void> {
  const res = await localFetch(`${host}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, keep_alive: 0 }),
  }, 15_000)
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(text || `Ollama refused to unload model (HTTP ${res.status})`)
  }
}

/** Unloads a running model from memory on any supported external runtime without deleting it. */
export async function unloadRuntimeModel(
  runtime: LocalRuntimeId,
  modelId: string,
  host?: string
): Promise<void> {
  if (runtime === 'ollama') {
    await unloadOllamaModel(modelId, host ?? LOCAL_RUNTIMES.ollama.defaultHost)
    return
  }
  if (runtime === 'lmstudio') {
    await invoke('unload_lmstudio_model', { modelKey: modelId })
    return
  }
  await releaseSplashMemory(host ?? LOCAL_RUNTIMES.splash.defaultHost)
}

export const SPLASH_SUGGESTIONS = [
  { model: 'unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M', note: 'MoE 35B-A3B · 24 GB+ Mac' },
  { model: 'unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_M', note: 'Dense 27B · 24 GB+ Mac' },
  { model: 'unsloth/Qwen3.6-35B-A3B-GGUF:UD-Q4_K_M', note: 'MoE 35B-A3B · DFlash2' },
  { model: 'unsloth/Inkling-2-Mini-GGUF:UD-Q4_K_M', note: 'Reasoning · 24 GB+ Mac' },
  { model: 'mlx-community/Qwen3.8-27B-4bit', note: 'MLX 4-bit' },
]

export async function probeRuntime(
  id: LocalRuntimeId,
  host = LOCAL_RUNTIMES[id].defaultHost
): Promise<RuntimeProbe> {
  try {
    if (id === 'ollama') return await probeOllama(host)
    if (id === 'splash') return await probeSplash(host)
    return await probeLmStudio(host)
  } catch (error) {
    return { running: false, models: [], error: errorMessage(error) }
  }
}

/* ------------------------------------------------------------------ */
/* Downloads                                                          */
/* ------------------------------------------------------------------ */

/**
 * `ollama pull <model>`, streamed. `model` is a library tag such as
 * `qwen3:8b` or a Hugging Face GGUF as `hf.co/<repo>:<QUANT>`.
 */
export async function pullOllamaModel(
  model: string,
  onProgress: (p: DownloadProgress) => void,
  signal?: AbortSignal,
  host = LOCAL_RUNTIMES.ollama.defaultHost
): Promise<void> {
  const res = await fetchTauri(`${host}/api/pull`, {
    method: 'POST',
    headers: { ...LOCAL_HEADERS, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, stream: true }),
    signal,
  })
  if (!res.ok || !res.body) {
    throw new Error(`Ollama refused the download (HTTP ${res.status})`)
  }

  // Ollama reports one line per layer; sum the layers it has announced so the
  // bar covers the whole model rather than restarting for each blob.
  const layers = new Map<string, { total: number; completed: number }>()
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let lastTick = Date.now()
  let lastCompleted = 0
  let lastEmitAt = 0
  let lastStatus = ''
  let bytesPerSecond: number | undefined

  const handleLine = (line: string, force = false) => {
    if (!line.trim()) return
    const evt = JSON.parse(line) as {
      status?: string
      digest?: string
      total?: number
      completed?: number
      error?: string
    }
    if (evt.error) throw new Error(evt.error)
    if (evt.digest && typeof evt.total === 'number') {
      layers.set(evt.digest, {
        total: evt.total,
        completed: evt.completed ?? 0,
      })
    }
    let total = 0
    let completed = 0
    for (const l of layers.values()) {
      total += l.total
      completed += l.completed
    }
    const now = Date.now()
    if (now - lastTick >= 1000) {
      bytesPerSecond = ((completed - lastCompleted) * 1000) / (now - lastTick)
      lastTick = now
      lastCompleted = completed
    }
    const status = evt.status ?? ''
    if (force || status !== lastStatus || now - lastEmitAt >= 100 || (total > 0 && completed >= total)) {
      lastEmitAt = now
      lastStatus = status
      onProgress({
        status,
        completedBytes: completed,
        totalBytes: total,
        bytesPerSecond,
      })
    }
  }

  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let nl: number
      while ((nl = buffer.indexOf('\n')) >= 0) {
        handleLine(buffer.slice(0, nl))
        buffer = buffer.slice(nl + 1)
      }
    }
    buffer += decoder.decode()
    handleLine(buffer, true)
  } finally {
    ollamaShowCache.delete(`${host}|${model}`)
    try {
      await reader.cancel()
    } catch {
      /* already closed */
    }
    try {
      reader.releaseLock()
    } catch {
      /* already released */
    }
  }
}

/**
 * LM Studio's download job. `model` is a catalog key (`qwen/qwen3-8b`) or a
 * Hugging Face URL; `quantization` only applies to a Hugging Face URL.
 */
export async function downloadLmStudioModel(
  model: string,
  quantization: string | undefined,
  onProgress: (p: DownloadProgress) => void,
  signal?: AbortSignal,
  host = LOCAL_RUNTIMES.lmstudio.defaultHost
): Promise<void> {
  const res = await localFetch(
    `${host}/api/v1/models/download`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(quantization ? { model, quantization } : { model }),
      signal,
    },
    30_000
  )
  if (res.status === 404) {
    throw new Error(
      'This LM Studio version has no download API. Update LM Studio to 0.4 or newer.'
    )
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(text || `LM Studio refused the download (HTTP ${res.status})`)
  }
  const job = (await res.json()) as {
    job_id?: string
    status: string
    total_size_bytes?: number
  }
  if (job.status === 'already_downloaded' || job.status === 'completed') {
    onProgress({
      status: job.status,
      completedBytes: job.total_size_bytes ?? 1,
      totalBytes: job.total_size_bytes ?? 1,
    })
    return
  }
  if (!job.job_id) throw new Error('LM Studio did not return a download job')

  for (;;) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    await sleepAbortable(1000, signal)
    const s = await localFetch(
      `${host}/api/v1/models/download/status/${encodeURIComponent(job.job_id)}`,
      { signal }
    )
    if (!s.ok) throw new Error(`LM Studio status check failed (HTTP ${s.status})`)
    const st = (await s.json()) as {
      status: string
      total_size_bytes?: number
      downloaded_bytes?: number
      bytes_per_second?: number
    }
    onProgress({
      status: st.status,
      completedBytes: st.downloaded_bytes ?? 0,
      totalBytes: st.total_size_bytes ?? job.total_size_bytes ?? 0,
      bytesPerSecond: st.bytes_per_second,
    })
    if (st.status === 'completed') return
    if (st.status === 'failed') throw new Error('LM Studio reported the download failed')
  }
}

/* ------------------------------------------------------------------ */
/* Hugging Face search (GGUF repos both runtimes can pull)            */
/* ------------------------------------------------------------------ */

export interface HfGgufRepo {
  id: string
  downloads: number
  likes: number
}

export interface HfGgufFile {
  quant: string
  fileName: string
  sizeBytes: number
}

export interface HfModelHit extends HfGgufRepo {
  format: 'gguf' | 'mlx'
  pipelineTag?: string
}

/** Full-text model search on Hugging Face, limited to one weight format. */
export async function searchHuggingFace(
  query: string,
  format: 'gguf' | 'mlx',
  signal?: AbortSignal,
  limit = 20
): Promise<HfModelHit[]> {
  const q = query.trim()
  if (!q) return []
  const url =
    'https://huggingface.co/api/models?' +
    new URLSearchParams({
      search: q,
      filter: format,
      sort: 'downloads',
      direction: '-1',
      limit: String(limit),
    }).toString()
  const res = await fetch(url, { signal })
  if (!res.ok) throw new Error(`Hugging Face search failed (HTTP ${res.status})`)
  const data = (await res.json()) as {
    id: string
    downloads?: number
    likes?: number
    pipeline_tag?: string
  }[]
  return data.map((r) => ({
    id: r.id,
    downloads: r.downloads ?? 0,
    likes: r.likes ?? 0,
    format,
    pipelineTag: r.pipeline_tag,
  }))
}

export async function searchHuggingFaceGguf(
  query: string,
  signal?: AbortSignal
): Promise<HfGgufRepo[]> {
  return searchHuggingFace(query, 'gguf', signal)
}

const QUANT_RE = /(IQ\d_[A-Z0-9_]+|Q\d_K_[A-Z]+|Q\d_K|Q\d_\d|Q\d|BF16|F16|F32)/i

export function quantFromFileName(fileName: string): string | null {
  const m = fileName.match(QUANT_RE)
  return m ? m[1].toUpperCase() : null
}

/** The single-file GGUF weights in a repo, one per quantization. */
export async function listGgufFiles(
  repoId: string,
  signal?: AbortSignal
): Promise<HfGgufFile[]> {
  const parts = repoId.trim().split('/')
  if (parts.length !== 2 || !parts[0] || !parts[1] || parts.some((p) => p === '.' || p === '..')) {
    throw new Error(`Invalid Hugging Face repository ID: ${repoId}`)
  }
  const safeRepo = `${encodeURIComponent(parts[0])}/${encodeURIComponent(parts[1])}`
  const res = await fetch(
    `https://huggingface.co/api/models/${safeRepo}?blobs=true`,
    { signal }
  )
  if (!res.ok) throw new Error(`Hugging Face repo lookup failed (HTTP ${res.status})`)
  const data = (await res.json()) as {
    siblings?: { rfilename: string; size?: number; lfs?: { size: number } }[]
  }
  const files: HfGgufFile[] = []
  for (const s of data.siblings ?? []) {
    const name = s.rfilename
    if (!name.toLowerCase().endsWith('.gguf')) continue
    // Split shards and vision projectors cannot be pulled as one quant.
    if (/-\d{5}-of-\d{5}\.gguf$/i.test(name) || /mmproj/i.test(name)) continue
    const quant = quantFromFileName(name)
    if (!quant) continue
    files.push({
      quant,
      fileName: name,
      sizeBytes: s.lfs?.size ?? s.size ?? 0,
    })
  }
  return files.sort((a, b) => a.sizeBytes - b.sizeBytes)
}

/** The name each runtime needs to fetch one quantization of a HF repo. */
export function hfPullName(runtime: LocalRuntimeId, repoId: string, quant: string) {
  return runtime === 'ollama'
    ? { model: `hf.co/${repoId}:${quant}` }
    : { model: `https://huggingface.co/${repoId}`, quantization: quant }
}

/** A few well-known Ollama library tags, offered before the user types. */
export const OLLAMA_SUGGESTIONS = [
  { tag: 'qwen3:4b', note: '~2.6 GB' },
  { tag: 'qwen3:8b', note: '~5.2 GB' },
  { tag: 'gemma3:4b', note: '~3.3 GB' },
  { tag: 'llama3.2:3b', note: '~2.0 GB' },
  { tag: 'phi4-mini', note: '~2.5 GB' },
  { tag: 'nomic-embed-text', note: '~270 MB, embeddings' },
]

/** Providers backed by a local runtime: usable without an API key. */
export function isLocalRuntimeProvider(provider: string): boolean {
  return provider === 'ollama' || provider === 'lmstudio' || provider === 'splash'
}

/** Removes a pulled model from Ollama (`ollama rm`). */
export async function deleteOllamaModel(
  model: string,
  host = LOCAL_RUNTIMES.ollama.defaultHost
): Promise<void> {
  const res = await localFetch(
    `${host}/api/delete`,
    {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      // `model` since Ollama 0.5; older servers read `name`.
      body: JSON.stringify({ model, name: model }),
    },
    15_000
  )
  if (!res.ok) throw new Error(`Ollama could not delete ${model} (HTTP ${res.status})`)
  ollamaShowCache.delete(`${host}|${model}`)
}

export interface OllamaShow {
  arch: GgufArch | null
  /** Jane's capability names, mapped from Ollama's. */
  capabilities: string[]
  /** Context length the model was trained for. */
  trainedContext?: number
}

const OLLAMA_CAPABILITY: Record<string, string> = {
  completion: 'completion',
  tools: 'tools',
  vision: 'vision',
  thinking: 'reasoning',
  embedding: 'embeddings',
  audio: 'audio',
}

const ollamaShowCache = new Map<string, Promise<OllamaShow | null>>()

/** `/api/show` for a pulled model, once per session (its details never change). */
export function fetchOllamaShow(
  model: string,
  host = LOCAL_RUNTIMES.ollama.defaultHost
): Promise<OllamaShow | null> {
  const key = `${host}|${model}`
  let pending = ollamaShowCache.get(key)
  if (!pending) {
    pending = loadOllamaShow(model, host).then((show) => {
      if (!show) ollamaShowCache.delete(key)
      return show
    })
    ollamaShowCache.set(key, pending)
  }
  return pending
}

async function loadOllamaShow(model: string, host: string): Promise<OllamaShow | null> {
  try {
    const res = await localFetch(`${host}/api/show`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model }),
    })
    if (!res.ok) return null
    const data = (await res.json()) as {
      model_info?: Record<string, unknown>
      capabilities?: string[]
    }
    const info = data.model_info
    const arch = info
      ? archFromHeader(new Map(Object.entries(info)) as Parameters<typeof archFromHeader>[0])
      : null
    const ctxKey = info && Object.keys(info).find((k) => k.endsWith('.context_length'))
    return {
      arch,
      capabilities: (data.capabilities ?? ['completion'])
        .map((c) => OLLAMA_CAPABILITY[c])
        .filter((c): c is string => Boolean(c)),
      trainedContext: ctxKey ? Number(info[ctxKey]) || undefined : undefined,
    }
  } catch {
    return null
  }
}

/**
 * Architecture of a model Ollama has pulled, from `/api/show`. Its
 * `model_info` uses the GGUF key names, so the GGUF mapping applies as is.
 */
export async function fetchOllamaArch(
  model: string,
  host = LOCAL_RUNTIMES.ollama.defaultHost
): Promise<GgufArch | null> {
  return (await fetchOllamaShow(model, host))?.arch ?? null
}

/**
 * The context window Ollama is serving `model` with right now (from
 * `/api/ps` while loaded), or `null` when it is not currently loaded.
 */
export async function ollamaServedContext(
  model: string,
  host = LOCAL_RUNTIMES.ollama.defaultHost
): Promise<number | null> {
  try {
    const res = await localFetch(`${host}/api/ps`, {}, 2000)
    if (res.ok) {
      const data = (await res.json()) as {
        models?: { name?: string; model?: string; context_length?: number }[]
      }
      const hit = data.models?.find((m) => m.model === model || m.name === model)
      if (hit?.context_length) return hit.context_length
    }
  } catch {
    // Fall through to null so callers can prefer configured context.
  }
  return null
}

/** Ollama's num_ctx when neither the model nor the server overrides it. */
export const OLLAMA_DEFAULT_CONTEXT = 4096
