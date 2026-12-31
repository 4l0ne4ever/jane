import { invoke } from '@tauri-apps/api/core'
import {
  TorBlocklistStatus,
  TorConnectionStatus,
  TorFetchedPage,
  TorRequestConfig,
  TorSearchResponse,
} from './types'

export type {
  TorBlocklistStatus,
  TorConnectionStatus,
  TorFetchedPage,
  TorRequestConfig,
  TorSearchResponse,
  TorSearchResult,
} from './types'

export async function torSearch(
  query: string,
  count?: number,
  config?: TorRequestConfig
): Promise<TorSearchResponse> {
  return await invoke('plugin:torsearch|tor_search', {
    query,
    count,
    engine: config?.engine,
    socksProxy: config?.socksProxy,
    endpoint: config?.endpoint,
    allowClearweb: config?.allowClearweb,
    blocklist: config?.blocklist,
    blocklistCustom: config?.blocklistCustom,
  })
}

export async function torFetch(
  url: string,
  config?: TorRequestConfig
): Promise<TorFetchedPage> {
  return await invoke('plugin:torsearch|tor_fetch', {
    url,
    socksProxy: config?.socksProxy,
    allowClearweb: config?.allowClearweb,
    blocklist: config?.blocklist,
    blocklistCustom: config?.blocklistCustom,
  })
}

export async function torCheckConnection(
  socksProxy?: string
): Promise<TorConnectionStatus> {
  return await invoke('plugin:torsearch|tor_check_connection', {
    socksProxy,
  })
}

export async function torBlocklistStatus(): Promise<TorBlocklistStatus> {
  return await invoke('plugin:torsearch|tor_blocklist_status')
}

export async function torBlocklistUpdate(
  socksProxy?: string
): Promise<TorBlocklistStatus> {
  return await invoke('plugin:torsearch|tor_blocklist_update', { socksProxy })
}

/** Validates a blocklist entry; resolves to the form it is matched by. */
export async function torBlocklistCheckEntry(entry: string): Promise<string> {
  return await invoke('plugin:torsearch|tor_blocklist_check_entry', { entry })
}
