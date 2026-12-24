import type { UIMessage } from '@ai-sdk/react'
import { estimateMessageTokens } from './context-manager'

/**
 * Compaction of a long chat, whatever the model's context window.
 *
 * A window of hundreds of thousands of tokens holds a chat long past the point
 * where re-reading it is fast: a cache miss on a model streamed from the SSD
 * re-reads 300K tokens for half an hour before it answers. Past
 * [LONG_CHAT_TOKENS], the oldest turns become one summary and the most recent
 * [LONG_CHAT_KEEP_TOKENS] stay word for word.
 *
 * The summary is kept per thread, with the last message it covers, so the
 * next turns send the very same summary and messages after it: the prompt's
 * beginning does not move, and the engine's prompt cache keeps working until
 * the chat grows past the threshold again.
 */
export const LONG_CHAT_TOKENS = 300_000
export const LONG_CHAT_KEEP_TOKENS = 60_000

/** What a summary replaces: up to and including `upToId`. */
export interface LongChatSummary {
  upToId: string
  summary: string
}

export const SUMMARY_MESSAGE_PREFIX = '[Summary of the earlier conversation]'

/** The instruction that ends the conversation sent for summarizing. */
export const SUMMARIZE_INSTRUCTION =
  'The conversation above is getting long. Write a summary of it that lets ' +
  'the conversation continue without it: the goals, the facts and figures ' +
  'found, the decisions taken, the files, links and code that matter, what ' +
  'was asked last and what is still open. Keep names, numbers and quotes ' +
  'exact. Write it in the language of the conversation. Answer with the ' +
  'summary alone, without calling any tool.'

const summaryId = (s: LongChatSummary) => `long-chat-summary-${s.upToId}`

/** What the assistant answers to the summary, so the turns still alternate. */
export const SUMMARY_ACK = 'Understood. I have the summary of our earlier conversation.'

/**
 * The summary as the first exchange of what is sent: a user turn with it and
 * a short assistant answer. Two user turns in a row would be merged, the
 * earlier one's text dropped (coalesceMessagesForAlternation), so the summary
 * gets an answer of its own.
 */
export function summaryMessages(s: LongChatSummary): UIMessage[] {
  return [
    {
      id: summaryId(s),
      role: 'user',
      parts: [{ type: 'text', text: `${SUMMARY_MESSAGE_PREFIX}\n${s.summary}` }],
    },
    {
      id: `${summaryId(s)}-ack`,
      role: 'assistant',
      parts: [{ type: 'text', text: SUMMARY_ACK }],
    },
  ]
}

export function isSummaryMessage(m: UIMessage): boolean {
  return m.id.startsWith('long-chat-summary-')
}

/**
 * The chat with a stored summary in place of what it covers; null when the
 * message it ends at is no longer in the chat (deleted, regenerated past).
 */
export function applyStoredSummary(
  messages: UIMessage[],
  stored: LongChatSummary | undefined
): UIMessage[] | null {
  if (!stored) return null
  const at = messages.findIndex((m) => m.id === stored.upToId)
  if (at < 0) return null
  return [...summaryMessages(stored), ...messages.slice(at + 1)]
}

/**
 * Where to cut a chat over `threshold` tokens: the index of the first message
 * kept, a user turn, so a tool call and its result are never split, with at
 * most `keepTokens` from there on (or the last user turn alone, when that is
 * bigger). Null when the chat is under the threshold or has no such turn to
 * cut at past its first message.
 */
export function planLongChatCut(
  messages: UIMessage[],
  threshold = LONG_CHAT_TOKENS,
  keepTokens = LONG_CHAT_KEEP_TOKENS
): number | null {
  const sizes = messages.map(estimateMessageTokens)
  const total = sizes.reduce((a, b) => a + b, 0)
  if (total <= threshold) return null
  let cut: number | null = null
  let kept = 0
  for (let i = messages.length - 1; i >= 1; i--) {
    kept += sizes[i]
    if (messages[i].role !== 'user' || isSummaryMessage(messages[i])) continue
    if (kept > keepTokens && cut !== null) break
    cut = i
  }
  return cut
}

/** A model's answer without the reasoning a template left in its text. */
export function cleanSummary(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^[\s\S]*<\/think>/i, '')
    .trim()
}

const storageKey = (threadId: string) => `jane:long-chat-summary:${threadId}`

export function loadLongChatSummary(threadId: string | undefined): LongChatSummary | undefined {
  if (!threadId) return undefined
  try {
    const raw = globalThis.localStorage?.getItem(storageKey(threadId))
    if (!raw) return undefined
    const v = JSON.parse(raw) as Partial<LongChatSummary>
    return typeof v.upToId === 'string' && typeof v.summary === 'string' && v.summary
      ? { upToId: v.upToId, summary: v.summary }
      : undefined
  } catch {
    return undefined
  }
}

export function saveLongChatSummary(threadId: string | undefined, s: LongChatSummary): void {
  if (!threadId) return
  try {
    globalThis.localStorage?.setItem(storageKey(threadId), JSON.stringify(s))
  } catch {
    // A summary that cannot be kept is made again next time.
  }
}
