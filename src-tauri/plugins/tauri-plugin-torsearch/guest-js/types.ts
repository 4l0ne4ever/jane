export interface TorSearchResult {
  title: string
  url: string
  snippet: string
  engine?: string
  published_at?: string
}

/** `tor_search` results: `results` for a UI to list, `content` for the model
 * (every result rendered inside one per-call `<untrusted_tor_data>` envelope). */
export interface TorSearchResponse {
  results: TorSearchResult[]
  content: string
  nonce: string
}

export interface TorFetchedPage {
  url: string
  title: string
  content: string
  truncated: boolean
  nonce: string
}

export interface TorConnectionStatus {
  connected: boolean
  proxy_url: string
  source: 'daemon' | 'browser' | 'custom' | 'none'
  latency_ms: number
  message?: string
}

export interface TorRequestConfig {
  engine?: string
  socksProxy?: string
  endpoint?: string
  allowClearweb?: boolean
  /** The abuse blocklist (Ahmia's CSAM list). Unset means on. */
  blocklist?: boolean
  /** The user's own blocklist entries: hosts, URLs or MD5 hashes. */
  blocklistCustom?: string[]
}

export interface TorBlocklistStatus {
  path: string
  present: boolean
  entries: number
  /** Unix seconds of the last successful download. */
  updated_at?: number | null
  stale: boolean
  error?: string
}
