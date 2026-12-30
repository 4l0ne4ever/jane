import { describe, it, expect } from 'vitest'
import type { UIMessage } from '@ai-sdk/react'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { generateText } from 'ai'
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
  forgetLongChat,
  loadLongChatSummary,
  saveLongChatSummary,
  trimmedOutputsOf,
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
  it('turns reasoning off for Splash in the request itself', async () => {
    let body: Record<string, unknown> = {}
    const model = createOpenAICompatible({
      name: 'splash',
      baseURL: 'http://splash.test/v1',
      fetch: async (_url, init) => {
        body = JSON.parse(String(init?.body))
        return new Response(
          JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'S' }, finish_reason: 'stop' }] }),
          { headers: { 'content-type': 'application/json' } }
        )
      },
    }).languageModel('m')
    await generateText({ model, prompt: 'x', providerOptions: summaryProviderOptions('splash', undefined) })
    expect(body.reasoning_effort).toBe('none')
  })

  it('leaves other engines as they are', () => {
    const base = { openai: { reasoningEffort: 'high' } }
    expect(summaryProviderOptions('openai', base)).toBe(base)
    expect(summaryProviderOptions('ollama', undefined)).toBeUndefined()
  })
})

describe("an engine's capacity", () => {
  const refusal =
    'prompt does not fit in the SSD cache: 224848 tokens > 31423 tokens it holds for this request now; shorten the conversation, or restart the server with a larger --max-cache-disk'

  it("reads Splash's SSD cache refusal", () => {
    expect(parseEngineCapacity(refusal)).toEqual({
      request: 224848,
      holds: 31423,
      where: 'disk',
      refused: true,
    })
    expect(parseEngineCapacity('request (9 tokens) exceeds the available context size')).toBeNull()
  })

  it('reads the refusals for memory and for the window, and an answer that outgrew its room', () => {
    expect(
      parseEngineCapacity("prompt does not fit in this server's memory: 90000 tokens > 40000 tokens it holds for this request now; shorten the conversation")
    ).toEqual({ request: 90000, holds: 40000, where: 'memory', refused: true })
    expect(
      parseEngineCapacity('prompt exceeds the context window: 150000 tokens > 139249 maximum input tokens')
    ).toEqual({ request: 150000, holds: 139249, where: 'window', refused: true })
    expect(
      parseEngineCapacity('prompt does not fit in the SSD cache: 30000 tokens; shorten the conversation')
    ).toEqual({ request: 30000, holds: 30000, where: 'disk', refused: false })
  })

  it('leaves alone a request whose image is what does not fit', () => {
    expect(
      parseEngineCapacity("prompt does not fit in this server's memory: 9000 tokens > 4000 tokens it holds for this request now; send a smaller image, or restart")
    ).toBeNull()
  })

  it('cuts tighter each time a chat already cut to fit is refused', () => {
    clearEngineCapacity()
    noteEngineCapacity('t', 30_000, 1000)
    const first = chatBudget('t', 1000).threshold
    noteEngineCapacity('t', 30_000, 2000, true)
    const second = chatBudget('t', 2000).threshold
    expect(second).toBeLessThan(first)
    noteEngineCapacity('t', 30_000, 3000, true)
    expect(chatBudget('t', 3000).threshold).toBeLessThan(second)
    clearEngineCapacity()
  })

  it('keeps a chat within a window smaller than the long-chat threshold', () => {
    const b = chatBudget('t', 0, 139_249)
    expect(b.tight).toBe(true)
    expect(b.threshold).toBeLessThan(139_249)
    expect(b.keep + b.summaryOutput).toBeLessThan(b.threshold)
    expect(chatBudget('t', 0, 1_000_000)).toEqual(DEFAULT_CHAT_BUDGET)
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
    // What the chat keeps in store is untouched.
    expect((chat[1].parts[0] as { output: string }).output.length).toBeGreaterThan(40_000)
  })
})

describe('trimToolOutputs over many calls', () => {
  const calls = (n: number, chars = 20_000): UIMessage[] => [
    msg('u1', 'user', 20),
    ...Array.from(
      { length: n },
      (_, k) =>
        ({
          id: `a${k}`,
          role: 'assistant',
          parts: [
            {
              type: 'tool-web_fetch',
              toolCallId: `t${k}`,
              state: 'output-available',
              input: {},
              output: `page ${k} ` + 'p'.repeat(chars),
            },
          ],
        }) as unknown as UIMessage
    ),
  ]

  it('keeps the start of the prompt the same for several calls after a cut', () => {
    const remembered = new Map<string, number>()
    let moved = 0
    let last: string[] = []
    for (let n = 1; n <= 30; n++) {
      const now = trimToolOutputs(calls(n), 60_000, {}, remembered).map((m) => JSON.stringify(m))
      if (last.some((m, i) => m !== now[i])) moved++
      last = now
    }
    // Cut to just under the budget, every call past it would move the start.
    expect(moved).toBeGreaterThan(0)
    expect(moved).toBeLessThanOrEqual(6)
  })

  it('cuts even the newest outputs when they alone are over the budget', () => {
    const out = trimToolOutputs(calls(2, 400_000), 20_000)
    expect(JSON.stringify(out).length / 3.5).toBeLessThanOrEqual(20_000 + 100)
  })
})

describe('a chat measured before it was compacted', () => {
  it('is not read as its old size', () => {
    const kept = {
      ...msg('a9', 'assistant', 35_000),
      metadata: { contextTokens: 25_000 },
    } as UIMessage
    const stored = { upToId: 'a8', summary: 'S', measured: 25_000, scale: 1.1 }
    const chat = [...summaryMessages(stored), msg('u9', 'user'), kept, msg('u10', 'user')]
    expect(measuredScale(chat)).toBeGreaterThan(2)
    expect(measuredScale(chat, { stored })).toBe(1.1)
  })
})

describe('summarizing a chat that already has a summary', () => {
  it('keeps the earlier summary whole, whatever the budget', () => {
    const summary = 'fact '.repeat(400)
    const chat = [
      ...summaryMessages({ upToId: 'a0', summary }),
      ...Array.from({ length: 20 }, (_, i) => msg(`m${i}`, i % 2 ? 'assistant' : 'user', 9000)),
    ]
    const asked = condenseForSummary(chat, 2000)
    expect(asked[0].content).toContain(summary.trim())
    expect(asked.map((t) => t.role)).toEqual(asked.map((_, i) => (i % 2 ? 'assistant' : 'user')))
  })
})

describe('deleting a chat', () => {
  it('removes its summary and what was remembered of it', () => {
    saveLongChatSummary('gone', { upToId: 'a1', summary: 'private' })
    noteEngineCapacity('gone', 20_000)
    trimmedOutputsOf('gone').set('t1', 300)
    forgetLongChat('gone')
    expect(loadLongChatSummary('gone')).toBeUndefined()
    expect(chatBudget('gone')).toEqual(DEFAULT_CHAT_BUDGET)
    expect(trimmedOutputsOf('gone').size).toBe(0)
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
