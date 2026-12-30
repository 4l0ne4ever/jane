import { create } from 'zustand'
import { persist, createJSONStorage, type StateStorage } from 'zustand/middleware'
import { localStorageKey } from '@/constants/localStorage'

const memoryFallback = new Map<string, string>()

const safeStorage: StateStorage = {
  getItem: (name) => {
    try {
      if (typeof globalThis.localStorage?.getItem === 'function') {
        return globalThis.localStorage.getItem(name)
      }
    } catch {
      // ignore
    }
    return memoryFallback.get(name) ?? null
  },
  setItem: (name, value) => {
    try {
      if (typeof globalThis.localStorage?.setItem === 'function') {
        globalThis.localStorage.setItem(name, value)
        return
      }
    } catch {
      // ignore
    }
    memoryFallback.set(name, value)
  },
  removeItem: (name) => {
    try {
      if (typeof globalThis.localStorage?.removeItem === 'function') {
        globalThis.localStorage.removeItem(name)
        return
      }
    } catch {
      // ignore
    }
    memoryFallback.delete(name)
  },
}

export type TorSearchProviderId =
  | 'auto'
  | 'torch'
  | 'haystak'
  | 'tor66'
  | 'ahmia'
  | 'duckduckgo'
  | 'searxng'
  | 'custom'

export interface TorSearchProviderMeta {
  id: TorSearchProviderId
  label: string
  description: string
  requiresEndpoint?: boolean
  endpointPlaceholder?: string
}

export const TOR_SEARCH_PROVIDERS: readonly TorSearchProviderMeta[] = [
  {
    id: 'auto',
    label: 'Auto (Federated)',
    description:
      'Queries multiple .onion engines (Torch, Haystak, Tor66, Ahmia) over Tor and deduplicates results.',
  },
  {
    id: 'torch',
    label: 'Torch (.onion)',
    description: 'Long-running uncensored .onion search index.',
  },
  {
    id: 'haystak',
    label: 'Haystak (.onion)',
    description: 'Large .onion darkweb index.',
  },
  {
    id: 'tor66',
    label: 'Tor66 (.onion)',
    description: 'Direct .onion directory and search engine.',
  },
  {
    id: 'ahmia',
    label: 'Ahmia (.onion)',
    description: 'Hidden-service search engine accessed strictly via its .onion mirror.',
  },
  {
    id: 'duckduckgo',
    label: 'DuckDuckGo (.onion)',
    description: 'DuckDuckGo HTML hidden service over Tor.',
  },
  {
    id: 'searxng',
    label: 'SearXNG (over Tor)',
    description: 'Self-hosted SearXNG (.onion or clearweb over Tor) JSON API.',
    requiresEndpoint: true,
    endpointPlaceholder: 'http://your-searxng-instance.onion',
  },
  {
    id: 'custom',
    label: 'Custom Engine',
    description: 'Any custom .onion search URL template (use {query} placeholder or ?q=).',
    requiresEndpoint: true,
    endpointPlaceholder: 'http://your-engine.onion/search?q={query}',
  },
] as const

interface TorSearchConfigState {
  enabled: boolean
  provider: TorSearchProviderId
  socksProxy: string
  endpoint: string
  allowClearweb: boolean
  taintGuard: boolean
  /** Ahmia's CSAM list plus `blocklistCustom`. On unless turned off. */
  blocklistEnabled: boolean
  /** The user's own entries: hosts, URLs or MD5 hashes, as typed. */
  blocklistCustom: string[]
  setEnabled: (enabled: boolean) => void
  setProvider: (provider: TorSearchProviderId) => void
  setSocksProxy: (socksProxy: string) => void
  setEndpoint: (endpoint: string) => void
  setAllowClearweb: (allow: boolean) => void
  setTaintGuard: (enabled: boolean) => void
  setBlocklistEnabled: (enabled: boolean) => void
  addBlocklistEntry: (entry: string) => void
  removeBlocklistEntry: (entry: string) => void
}

export const useTorSearchConfig = create<TorSearchConfigState>()(
  persist(
    (set) => ({
      enabled: false,
      provider: 'auto',
      socksProxy: '',
      endpoint: '',
      allowClearweb: false,
      taintGuard: true,
      blocklistEnabled: true,
      blocklistCustom: [],
      setEnabled: (enabled) => set({ enabled }),
      setProvider: (provider) => set({ provider }),
      setSocksProxy: (socksProxy) => set({ socksProxy }),
      setEndpoint: (endpoint) => set({ endpoint }),
      setAllowClearweb: (allowClearweb) => set({ allowClearweb }),
      setTaintGuard: (taintGuard) => set({ taintGuard }),
      setBlocklistEnabled: (blocklistEnabled) => set({ blocklistEnabled }),
      addBlocklistEntry: (entry) =>
        set((s) => {
          const trimmed = entry.trim()
          if (!trimmed || s.blocklistCustom.includes(trimmed)) return s
          return { blocklistCustom: [...s.blocklistCustom, trimmed] }
        }),
      removeBlocklistEntry: (entry) =>
        set((s) => ({
          blocklistCustom: s.blocklistCustom.filter((e) => e !== entry),
        })),
    }),
    {
      name: localStorageKey.settingTorSearch,
      storage: createJSONStorage(() => safeStorage),
    }
  )
)
