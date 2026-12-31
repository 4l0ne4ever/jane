import type { UIMessage } from '@ai-sdk/react'
import type { JSONObject } from '@ai-sdk/provider'
import { estimateMessageTokens, estimateTokens } from './context-manager'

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
/**
 * At most this much of the old turns is sent to be summarized. Summarizing
 * the chat as it is would re-read all of it, tool outputs included, for as
 * long as the slow turn compaction is there to avoid: its words, with each
 * tool call and long text cut short, say what a summary needs.
 */
export const SUMMARY_INPUT_TOKENS = 48_000

/** What a summary replaces: up to and including `upToId`. */
export interface LongChatSummary {
  upToId: string
  summary: string
  /**
   * The chat's size the engine had last reported when this was made, and the
   * scale it gave. The answers kept after the summary still carry that report,
   * which measured the chat before it was cut: read against the short chat it
   * would say it is several times its size, and cut it again at once.
   */
  measured?: number
  scale?: number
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

/** Who writes the summary: no tools, nothing of the chat's own system prompt. */
export const SUMMARIZER_SYSTEM =
  'You write faithful, compact summaries of conversations between a user and an assistant.'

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
  keepTokens = LONG_CHAT_KEEP_TOKENS,
  sizing: ChatSizing = {}
): number | null {
  const scale = measuredScale(messages, sizing)
  const sizes = messages.map((m) => estimateMessageTokens(m) * scale)
  const total = sizes.reduce((a, b) => a + b, (sizing.overhead ?? 0) * scale)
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

/** What a chat's size is read from, besides its messages. */
export interface ChatSizing {
  /** Estimated tokens of the system prompt and tool definitions sent with it. */
  overhead?: number
  /** The summary the chat starts with, if it has one. */
  stored?: LongChatSummary
}

/**
 * How many real tokens one estimated token is in this chat, from the size the
 * engine last reported (`contextTokens` on an answer). Characters / 3.5 is
 * short for Vietnamese and leaves out the system prompt and tool definitions,
 * so a chat the engine counts at 330K can be estimated under 300K. 1 without
 * a report, or with one far off the estimate: an answer sent before the chat
 * was last compacted measured the chat it had then.
 */
export function measuredScale(messages: UIMessage[], sizing: ChatSizing = {}): number {
  const { overhead = 0, stored } = sizing
  let estimated = messages.reduce((a, m) => a + estimateMessageTokens(m), overhead)
  for (let i = messages.length - 1; i >= 0; i--) {
    const measured = reportedSize(messages[i])
    if (messages[i].role === 'assistant' && measured) {
      if (stored?.measured === measured) return stored.scale ?? 1
      const ratio = estimated > 0 ? measured / estimated : 0
      return ratio >= 1 && ratio <= 3 ? ratio : 1
    }
    estimated -= estimateMessageTokens(messages[i])
  }
  return 1
}

/**
 * The chat's size the engine reported with an answer: `contextTokens`, or for
 * an answer saved before it was kept, its usage when it took one step (a tool
 * loop's usage is the sum of its steps' prompts).
 */
function reportedSize(m: UIMessage): number | undefined {
  const meta = m.metadata as
    | { contextTokens?: unknown; usage?: { inputTokens?: unknown; outputTokens?: unknown } }
    | undefined
  if (typeof meta?.contextTokens === 'number' && meta.contextTokens > 0) return meta.contextTokens
  const input = meta?.usage?.inputTokens
  if (typeof input !== 'number' || input <= 0) return undefined
  const steps = m.parts.filter((p) => p.type === 'step-start').length
  if (steps > 1) return undefined
  const output = meta?.usage?.outputTokens
  return input + (typeof output === 'number' ? output : 0)
}

/** The size the engine last reported for this chat, if it did. */
export function lastReportedSize(messages: UIMessage[]): number | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const measured = messages[i].role === 'assistant' ? reportedSize(messages[i]) : undefined
    if (measured) return measured
  }
  return undefined
}

/** Text over `max` characters as its start and end. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text
  const head = Math.ceil(max * 0.75)
  return `${text.slice(0, head)}\n[…]\n${text.slice(text.length - (max - head))}`
}

function toolLine(part: Record<string, unknown>, max: number): string {
  const name =
    typeof part.toolName === 'string' ? part.toolName : String(part.type).replace(/^tool-/, '')
  const show = (v: unknown) => {
    if (v === undefined || v === null) return ''
    const text = typeof v === 'string' ? v : JSON.stringify(v)
    return clip(text.replace(/"data":"[A-Za-z0-9+/=]{200,}"/g, '"data":"[image]"'), max)
  }
  const input = show(part.input)
  const output = show(part.output ?? part.errorText)
  return `[tool ${name}${input ? `: ${input}` : ''}${output ? ` → ${output}` : ''}]`
}

/** One message's words, each long text and tool call cut to `max` characters. */
function condenseMessage(m: UIMessage, max: number): string {
  const lines: string[] = []
  for (const part of m.parts as Array<Record<string, unknown>>) {
    const type = String(part.type)
    if (type === 'text' && typeof part.text === 'string') lines.push(clip(part.text, max))
    else if (type === 'file') lines.push(`[file: ${String(part.filename ?? part.mediaType ?? 'attachment')}]`)
    else if (type === 'dynamic-tool' || type.startsWith('tool-')) lines.push(toolLine(part, Math.ceil(max / 4)))
  }
  const files = (m.metadata as { inline_file_contents?: Array<{ name?: string; content?: string }> } | undefined)
    ?.inline_file_contents
  for (const f of Array.isArray(files) ? files : []) {
    if (f?.content) lines.push(`[attached ${f.name || 'file'}]\n${clip(f.content, max)}`)
  }
  return lines.join('\n').trim()
}

type Turn = { role: 'user' | 'assistant'; content: string }

const turnsSize = (turns: Turn[]) => turns.reduce((a, t) => a + estimateTokens(t.content), 0)

/**
 * The old turns' words in alternating user and assistant turns, every long
 * text and tool call cut short until all of it is under `budget` tokens. A
 * summary the chat already starts with stays whole and first: it is all that
 * is left of the turns before it.
 */
function condenseTurns(messages: UIMessage[], budget: number): Turn[] {
  const earlier = messages.find((m) => m.role === 'user' && isSummaryMessage(m))
  const head: Turn[] = earlier
    ? [
        { role: 'user', content: condenseMessage(earlier, Number.MAX_SAFE_INTEGER) },
        { role: 'assistant', content: SUMMARY_ACK },
      ]
    : []
  const rest = messages.filter((m) => !isSummaryMessage(m))
  const room = budget - turnsSize(head)
  let max = 8000
  let turns: Turn[] = []
  for (;;) {
    turns = []
    for (const m of rest) {
      if (m.role !== 'user' && m.role !== 'assistant') continue
      const text = condenseMessage(m, max)
      if (!text) continue
      const last = turns[turns.length - 1]
      if (last?.role === m.role) last.content += `\n\n${text}`
      else turns.push({ role: m.role, content: text })
    }
    if (turnsSize(turns) <= room || max <= 200) break
    max = Math.floor(max / 2)
  }
  // Over budget even at the shortest cut: the oldest turns go first.
  while (turns.length > 1 && turnsSize(turns) > room) turns.shift()
  if (turns[0]?.role === 'assistant') turns.unshift({ role: 'user', content: '[Earlier turns]' })
  return [...head, ...turns]
}

/** What is sent to be summarized: the old turns condensed, the instruction last. */
export function condenseForSummary(
  messages: UIMessage[],
  budget = SUMMARY_INPUT_TOKENS
): Turn[] {
  const turns = condenseTurns(messages, budget)
  const last = turns[turns.length - 1]
  if (last?.role === 'user') last.content += `\n\n${SUMMARIZE_INSTRUCTION}`
  else turns.push({ role: 'user', content: SUMMARIZE_INSTRUCTION })
  return turns
}

/**
 * The old turns cut short, in place of a summary the model could not write,
 * for a chat the engine would refuse whole.
 */
export function digestOfTurns(messages: UIMessage[], budget: number): string {
  return condenseTurns(messages, budget)
    .filter((t) => t.content !== SUMMARY_ACK)
    .map((t) => `${t.role}: ${t.content}`)
    .join('\n\n')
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
      ? {
          upToId: v.upToId,
          summary: v.summary,
          ...(typeof v.measured === 'number' ? { measured: v.measured } : {}),
          ...(typeof v.scale === 'number' ? { scale: v.scale } : {}),
        }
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

/** Everything kept for a chat's compaction, dropped when the chat is deleted. */
export function forgetLongChat(threadId: string): void {
  engineCapacity.delete(threadId)
  capacityRetry.delete(threadId)
  trimmedOutputs.delete(threadId)
  try {
    globalThis.localStorage?.removeItem(storageKey(threadId))
  } catch {
    // Nothing was kept.
  }
}

/**
 * The summary call's provider options: the chat's own, with reasoning off
 * where the engine takes it per request. Splash (`reasoning_effort: none`)
 * otherwise thinks through the old turns first, minutes of tokens before a
 * word of the summary. The key is the AI SDK's `reasoningEffort`, which it
 * sends as `reasoning_effort`: that name given here is overwritten.
 */
export function summaryProviderOptions(
  providerId: string,
  base: Record<string, JSONObject> | undefined
): Record<string, JSONObject> | undefined {
  if (providerId !== 'splash') return base
  return { ...base, splash: { ...base?.splash, reasoningEffort: 'none' } }
}

/**
 * What a chat may take now: compact past `threshold` tokens, keep `keep` of
 * them word for word, and send at most `summaryInput` to be summarized.
 */
export interface ChatBudget {
  threshold: number
  keep: number
  summaryInput: number
  /** At most this many tokens of summary. */
  summaryOutput: number
  /** Past the threshold the engine would refuse the chat, not just be slow. */
  tight: boolean
}

export const DEFAULT_CHAT_BUDGET: ChatBudget = {
  threshold: LONG_CHAT_TOKENS,
  keep: LONG_CHAT_KEEP_TOKENS,
  summaryInput: SUMMARY_INPUT_TOKENS,
  summaryOutput: 4096,
  tight: false,
}

/**
 * Tokens a Splash summary may take to think on top of its own: a model whose
 * template has no "off" (Muse Glimmer, Mistral 5 Nano) serves `none` as low.
 */
export const SUMMARY_THINKING_TOKENS = 2048

/** What an engine said when it refused a prompt for its size. */
export interface EngineCapacity {
  request: number
  /** What it takes now; the request itself when it gave no count. */
  holds: number
  /** What was short: room in the SSD cache, memory, or the context window. */
  where: 'disk' | 'memory' | 'window'
  /**
   * Whether the prompt was refused before a word was answered. False when the
   * prompt fit and the answer outgrew the room left for it.
   */
  refused: boolean
}

/**
 * Splash refusing a prompt for its size. It keeps a long prompt's state in
 * memory and on the SSD, and with either nearly full it takes far less than
 * the window:
 * "prompt does not fit in the SSD cache: 224848 tokens > 31423 tokens it holds
 * for this request now", the same with "this server's memory", or "prompt
 * exceeds the context window: 150000 tokens > 139249 maximum input tokens".
 * Null for a request whose image is what does not fit: cutting the chat would
 * not help.
 */
export function parseEngineCapacity(message: string): EngineCapacity | null {
  if (/smaller image|image tokens alone/i.test(message)) return null
  const m =
    /(?:does not fit in (the SSD cache|this server's memory)|exceeds the (context window)):\s*(\d+)\s*tokens?(?:\s*>\s*(\d+))?/i.exec(
      message
    )
  if (!m) return null
  const request = Number(m[3])
  const holds = m[4] === undefined ? request : Number(m[4])
  if (!(request > 0) || !(holds > 0)) return null
  const where = m[2] ? 'window' : /memory/i.test(m[1]) ? 'memory' : 'disk'
  return { request, holds, where, refused: m[4] !== undefined }
}

/** How long an engine's word on what it holds is trusted: the disk changes. */
export const ENGINE_CAPACITY_TTL_MS = 30 * 60 * 1000

const engineCapacity = new Map<string, { holds: number; at: number; squeeze: number }>()

/** How much tighter each refusal of a chat already cut to fit makes the cut. */
const SQUEEZE = 0.6

/**
 * Remember what the engine holds for this chat; the tighter word wins. A chat
 * refused although it was `cut` to what the engine had said was bigger than
 * estimated: the same budget would send the same prompt again, so it shrinks.
 */
export function noteEngineCapacity(
  threadId: string | undefined,
  holds: number,
  now = Date.now(),
  cut = false
): void {
  if (!threadId || !(holds > 0)) return
  const last = engineCapacity.get(threadId)
  const known = last && now - last.at < ENGINE_CAPACITY_TTL_MS ? last : undefined
  engineCapacity.set(threadId, {
    holds: known ? Math.min(known.holds, holds) : holds,
    at: now,
    squeeze: Math.max(0.2, (known?.squeeze ?? 1) * (cut ? SQUEEZE : 1)),
  })
}

/** Forget it, as tests and a server restart need. */
export function clearEngineCapacity(threadId?: string): void {
  if (threadId) engineCapacity.delete(threadId)
  else engineCapacity.clear()
}

/**
 * The budget for a chat: the default, or within what the engine takes, which
 * is its context `window` (0 when unknown) or less when it last said so. The
 * answer needs part of that too, so the chat is held to well under it.
 */
export function chatBudget(
  threadId: string | undefined,
  now = Date.now(),
  window = 0
): ChatBudget {
  const known = threadId ? engineCapacity.get(threadId) : undefined
  const fresh = known && now - known.at < ENGINE_CAPACITY_TTL_MS
  const holds = fresh ? known.holds * known.squeeze : Infinity
  const takes = window > 0 ? window : Infinity
  // What it holds is its word for one moment; the window does not move.
  const threshold = Math.floor(Math.min(holds * 0.6, takes * 0.75))
  if (threshold >= LONG_CHAT_TOKENS) return DEFAULT_CHAT_BUDGET
  const limit = Math.min(holds, takes)
  return {
    threshold,
    keep: Math.min(LONG_CHAT_KEEP_TOKENS, Math.floor(limit * 0.3)),
    summaryInput: Math.min(SUMMARY_INPUT_TOKENS, Math.floor(limit * 0.5)),
    summaryOutput: Math.min(4096, Math.max(512, Math.floor(limit * 0.1))),
    tight: true,
  }
}

export const TRIMMED_TOOL_OUTPUT_NOTE =
  '[Trimmed to fit what the model can take now; call the tool again for the whole result.]'

const isToolPart = (p: { type: string }) => p.type === 'dynamic-tool' || p.type.startsWith('tool-')

/** Each chat's cut tool outputs: call id to the characters kept of it. */
const trimmedOutputs = new Map<string, Map<string, number>>()

/** The outputs already cut in this chat, to cut the same way every time. */
export function trimmedOutputsOf(threadId: string | undefined): Map<string, number> {
  if (!threadId) return new Map()
  let known = trimmedOutputs.get(threadId)
  if (!known) trimmedOutputs.set(threadId, (known = new Map()))
  return known
}

/**
 * The chat with its tool outputs cut short until it is under `budget` tokens,
 * for sending only: what is kept in the chat stays whole. A turn's tool calls
 * cannot be compacted away (they follow its question), and a research turn
 * reading pages adds tens of thousands of tokens; cutting what the model
 * already read is what keeps such a turn going. The two newest outputs stay
 * whole unless they alone are too much: the model is working from them.
 *
 * Cutting an output changes the prompt from there on, and the engine reads all
 * that follows again. So once over the budget the older outputs are cut to
 * well under it, for many calls to come, and `remembered` keeps what was cut,
 * so the next requests start with the very same text.
 */
export function trimToolOutputs(
  messages: UIMessage[],
  budget: number,
  sizing: ChatSizing = {},
  remembered: Map<string, number> = new Map()
): UIMessage[] {
  let out = messages
  let sizes: number[] | undefined
  const cut = (i: number, j: number, max: number): boolean => {
    const part = out[i].parts[j] as { toolCallId?: string; output?: unknown }
    const text = typeof part.output === 'string' ? part.output : JSON.stringify(part.output) ?? ''
    if (text.length <= max + TRIMMED_TOOL_OUTPUT_NOTE.length + 1) return false
    if (out === messages) out = [...messages]
    const parts = [...out[i].parts]
    parts[j] = { ...parts[j], output: `${text.slice(0, max)}\n${TRIMMED_TOOL_OUTPUT_NOTE}` } as UIMessage['parts'][number]
    out[i] = { ...out[i], parts }
    if (sizes) sizes[i] = estimateMessageTokens(out[i])
    if (part.toolCallId) remembered.set(part.toolCallId, max)
    return true
  }
  const spots: Array<[number, number]> = []
  messages.forEach((m, i) =>
    m.parts.forEach((p, j) => {
      const part = p as { type: string; toolCallId?: string; output?: unknown }
      if (!isToolPart(part) || part.output === undefined) return
      spots.push([i, j])
      const max = part.toolCallId ? remembered.get(part.toolCallId) : undefined
      if (max !== undefined) cut(i, j, max)
    })
  )
  const scale = measuredScale(out, sizing)
  const perMessage = (sizes = out.map(estimateMessageTokens))
  const over = (limit: number) =>
    perMessage.reduce((a, n) => a + n, sizing.overhead ?? 0) * scale > limit
  if (!over(budget)) return out
  const older = spots.slice(0, Math.max(0, spots.length - 2))
  for (const max of [1500, 300]) {
    for (const [i, j] of older) {
      if (cut(i, j, max) && !over(budget * 0.7)) return out
    }
  }
  for (let max = Math.floor(budget); max >= 1000 && over(budget); max = Math.floor(max / 2)) {
    for (const [i, j] of spots.slice(-2)) cut(i, j, max)
  }
  return out
}

/** How many times in a row a turn Splash refused is sent again, cut to fit. */
export const CAPACITY_RETRIES = 2

const capacityRetry = new Map<string, { pending: boolean; attempts: number }>()

/** Splash refused this chat's prompt for its size: send it again, cut to fit. */
export function markCapacityRetry(threadId: string | undefined): void {
  if (!threadId) return
  const known = capacityRetry.get(threadId)
  capacityRetry.set(threadId, { pending: true, attempts: known?.attempts ?? 0 })
}

/**
 * Whether the turn that just failed is to be sent again as it stands (what
 * its tools found kept) rather than shown as an error: once per refusal, up
 * to [CAPACITY_RETRIES] in a row.
 */
export function takeCapacityRetry(threadId: string | undefined): boolean {
  if (!threadId) return false
  const known = capacityRetry.get(threadId)
  if (!known?.pending) return false
  if (known.attempts >= CAPACITY_RETRIES) {
    capacityRetry.set(threadId, { pending: false, attempts: known.attempts })
    return false
  }
  capacityRetry.set(threadId, { pending: false, attempts: known.attempts + 1 })
  return true
}

/** A reply came through: the next refusal starts counting again. */
export function resetCapacityRetries(threadId: string | undefined): void {
  if (threadId) capacityRetry.delete(threadId)
}
