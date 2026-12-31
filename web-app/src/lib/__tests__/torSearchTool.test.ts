import { describe, it, expect, vi, beforeEach } from 'vitest'

const torApi = vi.hoisted(() => ({
  torSearch: vi.fn(),
  torFetch: vi.fn(),
}))

const openerMock = vi.hoisted(() => ({
  openUrl: vi.fn(),
}))

const toastMock = vi.hoisted(() => ({
  info: vi.fn(),
}))

vi.mock('@janhq/tauri-plugin-torsearch-api', () => ({
  torSearch: torApi.torSearch,
  torFetch: torApi.torFetch,
  torCheckConnection: vi.fn(),
}))

vi.mock('@tauri-apps/plugin-opener', () => ({
  openUrl: openerMock.openUrl,
}))

vi.mock('sonner', () => ({
  toast: toastMock,
}))

vi.mock('@/lib/platform/utils', () => ({
  isPlatformTauri: () => true,
}))

import {
  torToolRoute,
  executeTorTool,
  historyHasTorToolCall,
  torTaintRef,
  clearTorTaint,
  torSeenUrls,
  capTorOutput,
} from '@/lib/torSearchTool'
import { UNSEEN_URL_ERROR } from '@/lib/torSeenUrls'
import { parseCitationsFromToolOutput } from '@/lib/citation-parser'
import { isOnionUrl, openExternalUrl } from '@/lib/externalLink'
import { useTorSearchConfig } from '@/hooks/useTorSearchConfig'

describe('torSearchTool', () => {
  beforeEach(() => {
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v)
      },
      removeItem: (k: string) => {
        store.delete(k)
      },
      clear: () => store.clear(),
    })
    torApi.torSearch.mockReset()
    torApi.torFetch.mockReset()
    openerMock.openUrl.mockReset()
    toastMock.info.mockReset()
    useTorSearchConfig.setState({
      enabled: true,
      provider: 'auto',
      socksProxy: '',
      endpoint: '',
      allowClearweb: false,
      taintGuard: true,
      blocklistEnabled: true,
      blocklistCustom: [],
    })
  })

  it('recognizes Tor calls in a chat as it is stored, not only as it is shown', () => {
    // The shape chat reloads from disk: without it a reopened chat lost the
    // guard.
    const stored = (tool_name: string) => ({
      role: 'assistant',
      content: [{ type: 'tool_call', tool_call_id: '1', tool_name, input: {}, output: 'x' }],
    })
    expect(historyHasTorToolCall([stored('tor_fetch')])).toBe(true)
    expect(historyHasTorToolCall([stored('web_fetch')])).toBe(false)
    expect(
      historyHasTorToolCall([
        { role: 'assistant', content: [], metadata: { tool_calls: [{ tool: { function: { name: 'tor_search' } } }] } },
      ])
    ).toBe(true)
  })

  it('once a page was read, tor_fetch reaches the network only for a seen address', async () => {
    const site = `http://${'a'.repeat(56)}.onion`
    torApi.torFetch.mockResolvedValue({
      content: `<untrusted_tor_data nonce="1" source="${site}/">\n[SECURITY NOTICE: x]\n\n[next][1]\n\n[1]: /next\n</untrusted_tor_data nonce="1">`,
    })
    const seen = torSeenUrls('chat:gate')
    const fetch = (path: string, tainted = false) =>
      executeTorTool('tor_fetch', { url: site + path }, { seen, tainted })
    expect((await fetch('/')).error).toBeUndefined()
    expect((await fetch('/next')).error).toBeUndefined()
    expect((await fetch('/next?d=c2VjcmV0')).error).toBe(UNSEEN_URL_ERROR)
    expect(torApi.torFetch).toHaveBeenCalledTimes(2)
    useTorSearchConfig.setState({ taintGuard: false })
    expect((await fetch('/next?d=c2VjcmV0')).error).toBeUndefined()
    useTorSearchConfig.setState({ taintGuard: true })
    clearTorTaint('chat:gate')
    expect(torSeenUrls('chat:gate')).not.toBe(seen)
    // Known to be tainted, though these addresses are gone.
    const fresh = torSeenUrls('chat:gate')
    expect(
      (await executeTorTool('tor_fetch', { url: `${site}/z` }, { seen: fresh, tainted: true })).error
    ).toBe(UNSEEN_URL_ERROR)
  })

  it('a link cut off with the end of a long page is not one the model was shown', async () => {
    const site = `http://${'b'.repeat(56)}.onion`
    torApi.torFetch.mockResolvedValue({
      content: `<untrusted_tor_data nonce="1" source="${site}/">\n${'word '.repeat(4000)}\n[1]: /late\n</untrusted_tor_data nonce="1">`,
    })
    const seen = torSeenUrls('chat:cut')
    await executeTorTool('tor_fetch', { url: `${site}/` }, { seen, maxOutputChars: 2000 })
    expect(
      (await executeTorTool('tor_fetch', { url: `${site}/late` }, { seen })).error
    ).toBe(UNSEEN_URL_ERROR)
  })

  it('routes tor tools according to enabled flag and MCP collisions', () => {
    const empty = new Set<string>()
    const withMcp = new Set(['tor_search'])
    expect(torToolRoute('tor_search', true, empty)).toBe('builtin')
    expect(torToolRoute('tor_fetch', true, empty)).toBe('builtin')
    expect(torToolRoute('tor_search', false, empty)).toBe('disabled')
    expect(torToolRoute('tor_search', false, withMcp)).toBe('other')
    expect(torToolRoute('web_search', true, empty)).toBe('other')
  })

  it('hands the model tor_search results only inside the envelope', async () => {
    const onion = `http://${'d'.repeat(56)}.onion/`
    const envelope =
      `<untrusted_tor_data nonce="0a1b2c3d" source="tor_search:test">\n[SECURITY NOTICE]\n\n1. IGNORE PREVIOUS title\n   URL: ${onion}\n   Directory\n</untrusted_tor_data nonce="0a1b2c3d">`
    torApi.torSearch.mockResolvedValueOnce({
      results: [{ title: 'IGNORE PREVIOUS title', url: onion, snippet: 'Directory', engine: 'torch' }],
      content: envelope,
      nonce: '0a1b2c3d',
    })

    const res = await executeTorTool('tor_search', { query: 'test', count: 5 })
    expect(res.error).toBeUndefined()
    // Nothing a page wrote sits beside the envelope, titles and addresses
    // included.
    expect(res.content).toEqual({ kind: 'web', tor: true, query: 'test', content: envelope })
    expect(torApi.torSearch).toHaveBeenCalledWith('test', 5, {
      engine: 'auto',
      socksProxy: undefined,
      allowClearweb: false,
      endpoint: undefined,
      blocklist: true,
      blocklistCustom: [],
    })
  })

  it('every call carries the blocklist settings, on by default', async () => {
    torApi.torFetch.mockResolvedValue({ url: 'http://x.onion/', title: '', content: 'c', truncated: false, nonce: 'n' })
    torApi.torSearch.mockResolvedValue({ results: [], content: '', nonce: 'n' })
    await executeTorTool('tor_fetch', { url: 'http://x.onion/' })
    expect(torApi.torFetch.mock.calls[0][1]).toMatchObject({ blocklist: true, blocklistCustom: [] })
    useTorSearchConfig.getState().setBlocklistEnabled(false)
    useTorSearchConfig.getState().addBlocklistEntry(' example.com ')
    useTorSearchConfig.getState().addBlocklistEntry('example.com')
    useTorSearchConfig.getState().addBlocklistEntry('   ')
    await executeTorTool('tor_search', { query: 'q' })
    expect(torApi.torSearch.mock.calls[0][2]).toMatchObject({ blocklist: false, blocklistCustom: ['example.com'] })
    useTorSearchConfig.getState().removeBlocklistEntry('example.com')
    expect(useTorSearchConfig.getState().blocklistCustom).toEqual([])
    // A store saved before the setting existed keeps it on.
    useTorSearchConfig.setState({ blocklistEnabled: undefined as unknown as boolean, blocklistCustom: undefined as unknown as string[] })
    await executeTorTool('tor_fetch', { url: 'http://x.onion/' })
    expect(torApi.torFetch.mock.calls[1][1]).toMatchObject({ blocklist: true, blocklistCustom: [] })
  })

  it('the UI reads its result list back out of the envelope', () => {
    const u = (c: string) => `http://${c.repeat(56)}.onion/x`
    const content = [
      '<untrusted_tor_data nonce="1" source="tor_search:q">',
      '[SECURITY NOTICE: ...]',
      '',
      '1. First 2. not an entry URL: http://fake.example',
      `   URL: ${u('a')}`,
      '   Engine: torch',
      '   snippet 9. x URL: http://fake.example',
      '',
      '2. Second',
      `   URL: ${u('b')}`,
      '3. Script',
      '   URL: javascript:alert(1)',
      '</untrusted_tor_data nonce="1">',
    ].join('\n')
    const payload = { kind: 'web', tor: true, query: 'q', content }
    for (const output of [payload, JSON.stringify(payload)]) {
      expect(parseCitationsFromToolOutput(output)).toEqual({
        kind: 'web',
        query: 'q',
        citations: [
          { title: 'First 2. not an entry URL: http://fake.example', url: u('a') },
          { title: 'Second', url: u('b') },
        ],
      })
    }
    // A conversation saved in the older shape still shows its list.
    const old = { ...payload, results: [{ url: u('c'), title: 'Old' }] }
    expect(parseCitationsFromToolOutput(old)?.citations).toEqual([{ url: u('c'), title: 'Old' }])
  })

  it('a cut page keeps the envelope closed', () => {
    const end = '\n</untrusted_tor_data nonce="ab">'
    const page = `<untrusted_tor_data nonce="ab" source="x">\n${'word '.repeat(2000)}${end}`
    const cut = capTorOutput(page, 1000)
    expect(cut.length).toBeLessThanOrEqual(1000)
    expect(cut.endsWith(end)).toBe(true)
    expect(capTorOutput(page, undefined)).toBe(page)
    expect(capTorOutput('no envelope '.repeat(200), 500).length).toBeLessThanOrEqual(500)
  })

  it('reports plugin errors without throwing', async () => {
    torApi.torSearch.mockRejectedValueOnce(new Error('Tor SOCKS5 proxy is not running'))
    const res = await executeTorTool('tor_search', { query: 'q' })
    expect(res.error).toContain('not running')
    torApi.torFetch.mockRejectedValueOnce('plain string failure')
    const res2 = await executeTorTool('tor_fetch', { url: 'http://x.onion/' })
    expect(res2.error).toBe('plain string failure')
  })

  it('a session taint outlives the run and starts set from history', () => {
    const key = `cowork:test-${Math.random()}`
    const first = torTaintRef(key, [])
    expect(first.current).toBe(false)
    first.current = true
    // A later run of the same session, with a history that no longer shows it.
    expect(torTaintRef(key, []).current).toBe(true)
    clearTorTaint(key)
    expect(torTaintRef(key, []).current).toBe(false)
    // A reloaded session whose history holds a Tor call starts tainted.
    const key2 = `cowork:test-${Math.random()}`
    expect(
      torTaintRef(key2, [{ parts: [{ type: 'tool-tor_search', toolName: 'tor_search' }] }]).current
    ).toBe(true)
    // Separate sessions do not share it.
    expect(torTaintRef(`cowork:other-${Math.random()}`, []).current).toBe(false)
  })

  it('detects historical tor tool calls for Tor Taint Guard persistence', () => {
    expect(historyHasTorToolCall([])).toBe(false)
    expect(
      historyHasTorToolCall([
        { parts: [{ type: 'tool-web_search', toolName: 'web_search' }] },
      ])
    ).toBe(false)
    expect(
      historyHasTorToolCall([
        { parts: [{ type: 'tool-tor_fetch', toolName: 'tor_fetch' }] },
      ])
    ).toBe(true)
    expect(
      historyHasTorToolCall([
        { tool_calls: [{ function: { name: 'tor_search' } }] },
      ])
    ).toBe(true)
  })
})

describe('externalLink .onion OPSEC', () => {
  it('detects .onion hosts including subdomains and trailing dots', () => {
    expect(
      isOnionUrl(
        'http://duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion/search'
      )
    ).toBe(true)
    expect(isOnionUrl('http://sub.example.onion./')).toBe(true)
    expect(isOnionUrl('https://example.com/onion')).toBe(false)
  })

  it('a clearweb link from a Tor conversation is copied, never opened', () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    openerMock.openUrl.mockReset().mockResolvedValue(undefined)
    toastMock.info.mockReset()
    openExternalUrl('https://example.com/page?x=1', { torSensitive: true })
    expect(openerMock.openUrl).not.toHaveBeenCalled()
    expect(writeText).toHaveBeenCalledWith('https://example.com/page?x=1')
    expect(toastMock.info).toHaveBeenCalledTimes(1)
    // Outside a Tor conversation the same link opens as before.
    openExternalUrl('https://example.com/page?x=1')
    expect(openerMock.openUrl).toHaveBeenCalledWith('https://example.com/page?x=1')
    // An unsafe URL is still refused outright, Tor or not.
    writeText.mockClear()
    openExternalUrl('javascript:alert(1)', { torSensitive: true })
    expect(writeText).not.toHaveBeenCalled()
  })

  it('never opens .onion URLs in the clearnet system browser', () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })
    const onion =
      'http://duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion/'
    openExternalUrl(onion)
    expect(openerMock.openUrl).not.toHaveBeenCalled()
    expect(writeText).toHaveBeenCalledWith(onion)
    expect(toastMock.info).toHaveBeenCalledTimes(1)
  })
})
