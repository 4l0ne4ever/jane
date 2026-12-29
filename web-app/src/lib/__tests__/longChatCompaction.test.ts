import { describe, it, expect } from 'vitest'
import type { UIMessage } from '@ai-sdk/react'
import {
  applyStoredSummary,
  cleanSummary,
  condenseForSummary,
  isSummaryMessage,
  measuredScale,
  SUMMARIZE_INSTRUCTION,
  summaryProviderOptions,
  planLongChatCut,
  summaryMessages,
} from '../longChatCompaction'

const msg = (id: string, role: 'user' | 'assistant', chars = 10): UIMessage =>
  ({ id, role, parts: [{ type: 'text', text: 'x'.repeat(chars) }] }) as UIMessage

describe('planLongChatCut', () => {
  it('does not cut a chat under the threshold', () => {
    expect(planLongChatCut([msg('u1', 'user'), msg('a1', 'assistant')], 1000, 100)).toBeNull()
  })

  it('cuts at a user turn, keeping about the recent budget', () => {
    // ~286 tokens per message.
    const chat = ['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4', 'a4'].map((id) =>
      msg(id, id.startsWith('u') ? 'user' : 'assistant', 1000)
    )
    const cut = planLongChatCut(chat, 1000, 700)!
    expect(chat[cut].id).toBe('u4')
    expect(planLongChatCut(chat, 1000, 1200)).toBe(4) // u3: two turns fit
  })

  it('keeps the last user turn whole even when it alone is over the budget', () => {
    const chat = [msg('u1', 'user'), msg('a1', 'assistant', 4000), msg('u2', 'user'), msg('a2', 'assistant', 4000)]
    expect(chat[planLongChatCut(chat, 1000, 10)!].id).toBe('u2')
  })

  it('never cuts at the summary it already sends', () => {
    const [s, ack] = summaryMessages({ upToId: 'a0', summary: 'S' })
    const chat = [s, ack, msg('a1', 'assistant', 8000)]
    expect(planLongChatCut(chat, 1000, 10)).toBeNull()
  })
})

describe('applyStoredSummary', () => {
  const chat = [msg('u1', 'user'), msg('a1', 'assistant'), msg('u2', 'user')]

  it('replaces what the summary covers with it', () => {
    const out = applyStoredSummary(chat, { upToId: 'a1', summary: 'S' })!
    expect(out.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    expect(isSummaryMessage(out[0]) && isSummaryMessage(out[1])).toBe(true)
    expect(out[2].id).toBe('u2')
  })

  it('is dropped once the message it ends at is gone', () => {
    expect(applyStoredSummary(chat, { upToId: 'gone', summary: 'S' })).toBeNull()
    expect(applyStoredSummary(chat, undefined)).toBeNull()
  })
})

describe('cleanSummary', () => {
  it('drops reasoning left in the text', () => {
    expect(cleanSummary('<think>hmm</think>\n- a')).toBe('- a')
    expect(cleanSummary('half a thought</think> - b')).toBe('- b')
    expect(cleanSummary('  - c ')).toBe('- c')
  })
})

describe('measuredScale', () => {
  const answer = (contextTokens: number, chars = 3500): UIMessage =>
    ({ ...msg('a', 'assistant', chars), metadata: { contextTokens } }) as UIMessage

  it("is the engine's count over the estimate up to the answer it measured", () => {
    // 1000 + 4 + 1000 + 4 estimated tokens; the engine counted 3012.
    expect(measuredScale([msg('u', 'user', 3500), answer(3012)])).toBeCloseTo(1.5, 1)
  })

  it("falls back on a one-step answer's usage, never a tool loop's sum", () => {
    const withUsage = (steps: number): UIMessage =>
      ({
        id: 'a',
        role: 'assistant',
        parts: [
          ...Array.from({ length: steps }, () => ({ type: 'step-start' })),
          { type: 'text', text: 'x'.repeat(3500) },
        ],
        metadata: { usage: { inputTokens: 2800, outputTokens: 212, totalTokens: 3012 } },
      }) as unknown as UIMessage
    expect(measuredScale([msg('u', 'user', 3500), withUsage(1)])).toBeCloseTo(1.5, 1)
    expect(measuredScale([msg('u', 'user', 3500), withUsage(3)])).toBe(1)
  })

  it('is 1 without a report, or with one far off the estimate', () => {
    expect(measuredScale([msg('u', 'user', 3500)])).toBe(1)
    // Measured before the chat was compacted: ten times what is left.
    expect(measuredScale([msg('u', 'user', 3500), answer(20_000)])).toBe(1)
  })
})

describe('condenseForSummary', () => {
  it('cuts long texts and tool output to fit the budget and ends with the instruction', () => {
    const tool = {
      id: 'a1',
      role: 'assistant',
      parts: [
        { type: 'tool-web_search', toolCallId: 't', state: 'output-available', input: { q: 'hcia' }, output: 'r'.repeat(200_000) },
        { type: 'text', text: 'found it' },
      ],
    } as unknown as UIMessage
    const turns = condenseForSummary([msg('u1', 'user', 300_000), tool, msg('u2', 'user', 20)], 10_000)
    const chars = turns.reduce((a, t) => a + t.content.length, 0)
    expect(chars / 3.5).toBeLessThanOrEqual(10_000)
    expect(turns.map((t) => t.role)).toEqual(['user', 'assistant', 'user'])
    expect(turns[1].content).toContain('[tool web_search: {"q":"hcia"}')
    expect(turns[1].content).toContain('found it')
    expect(turns[2].content.endsWith(SUMMARIZE_INSTRUCTION)).toBe(true)
  })
})


describe('summaryProviderOptions', () => {
  it('turns reasoning off for Splash and leaves other engines as they are', () => {
    expect(summaryProviderOptions('splash', undefined)).toEqual({ splash: { reasoning_effort: 'none' } })
    const google = { google: { thinkingConfig: { thinkingBudget: 0 } } }
    expect(summaryProviderOptions('google', google)).toBe(google)
  })
})
