import { describe, it, expect } from 'vitest'
import type { UIMessage } from '@ai-sdk/react'
import {
  applyStoredSummary,
  cleanSummary,
  isSummaryMessage,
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
