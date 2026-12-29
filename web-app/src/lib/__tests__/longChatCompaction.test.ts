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
  parseEngineCapacity,
  noteEngineCapacity,
  clearEngineCapacity,
  chatBudget,
  DEFAULT_CHAT_BUDGET,
  ENGINE_CAPACITY_TTL_MS,
  trimToolOutputs,
  TRIMMED_TOOL_OUTPUT_NOTE,
  CAPACITY_RETRIES,
  markCapacityRetry,
  takeCapacityRetry,
  resetCapacityRetries,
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

describe("an engine's capacity", () => {
  const refusal =
    'prompt does not fit in the SSD cache: 224848 tokens > 31423 tokens it holds for this request now; shorten the conversation, or restart the server with a larger --max-cache-disk'

  it("reads Splash's SSD cache refusal", () => {
    expect(parseEngineCapacity(refusal)).toEqual({ request: 224848, holds: 31423 })
    expect(parseEngineCapacity('request (9 tokens) exceeds the available context size')).toBeNull()
  })

  it('holds the chat within what the engine said, the tighter word winning, for a while', () => {
    clearEngineCapacity()
    expect(chatBudget('t')).toEqual(DEFAULT_CHAT_BUDGET)
    noteEngineCapacity('t', 40_000, 1000)
    noteEngineCapacity('t', 31_423, 2000)
    noteEngineCapacity('t', 90_000, 3000)
    const b = chatBudget('t', 3000)
    expect(b.threshold).toBe(Math.floor(31_423 * 0.6))
    expect(b.keep).toBeLessThan(b.threshold)
    expect(b.summaryInput).toBeLessThan(31_423)
    expect(chatBudget('other', 3000)).toEqual(DEFAULT_CHAT_BUDGET)
    expect(chatBudget('t', 3000 + ENGINE_CAPACITY_TTL_MS)).toEqual(DEFAULT_CHAT_BUDGET)
    clearEngineCapacity()
  })
})

describe('trimToolOutputs', () => {
  const research = (): UIMessage[] => [
    msg('u1', 'user', 20),
    {
      id: 'a1',
      role: 'assistant',
      parts: Array.from({ length: 6 }, (_, k) => ({
        type: 'tool-web_fetch',
        toolCallId: `t${k}`,
        state: 'output-available',
        input: { url: `https://e.x/${k}` },
        output: `page ${k} ` + 'p'.repeat(40_000),
      })),
    } as unknown as UIMessage,
  ]

  it('leaves a chat under the budget as it is', () => {
    const chat = research()
    expect(trimToolOutputs(chat, 1_000_000)).toBe(chat)
  })

  it('cuts the older outputs to fit, keeping the two newest and the chat itself whole', () => {
    const chat = research()
    const out = trimToolOutputs(chat, 30_000)
    const outputs = (out[1].parts as Array<{ output: string }>).map((p) => p.output)
    expect(outputs.slice(0, 4).every((o) => o.endsWith(TRIMMED_TOOL_OUTPUT_NOTE))).toBe(true)
    expect(outputs[0].startsWith('page 0 ')).toBe(true)
    expect(outputs.slice(4).every((o) => o.length > 40_000)).toBe(true)
    // What the chat keeps is untouched.
    expect((chat[1].parts[0] as { output: string }).output.length).toBeGreaterThan(40_000)
  })
})

describe('sending a refused turn again', () => {
  it('sends it again once per refusal, a few times in a row at most', () => {
    resetCapacityRetries('r')
    expect(takeCapacityRetry('r')).toBe(false)
    for (let i = 0; i < CAPACITY_RETRIES; i++) {
      markCapacityRetry('r')
      expect(takeCapacityRetry('r')).toBe(true)
      expect(takeCapacityRetry('r')).toBe(false)
    }
    markCapacityRetry('r')
    expect(takeCapacityRetry('r')).toBe(false)
    // A reply that came through starts the count again.
    resetCapacityRetries('r')
    markCapacityRetry('r')
    expect(takeCapacityRetry('r')).toBe(true)
    resetCapacityRetries('r')
  })
})
