/**
 * Token logprobs from Splash, collected per chat turn.
 *
 * Every Splash model instance (one per turn, see `ModelFactory.createSplashModel`)
 * owns its own collector, so two threads streaming at once, or a title request
 * fired after a reply, never mix their tokens. The collector is bound to the
 * turn's thread so the live viewer can follow it, and is compacted into the
 * assistant message's metadata when the turn finishes.
 */
import { useSplashLiveLogprobs } from '@/hooks/useSplashLogprobs'

export interface TopTokenLogprob {
  token: string
  logprob: number
}

export interface TokenLogprob {
  token: string
  logprob: number
  top_logprobs?: TopTokenLogprob[]
}

export interface SplashLogprobsCollector {
  tokens: TokenLogprob[]
  /** Thread whose live viewer mirrors this collector, once bound. */
  liveKey?: string
}

const collectors = new WeakMap<object, SplashLogprobsCollector>()

export function createSplashLogprobsCollector(): SplashLogprobsCollector {
  return { tokens: [] }
}

export function registerSplashLogprobsCollector(
  model: unknown,
  collector: SplashLogprobsCollector
): void {
  // The AI SDK's LanguageModel type also admits a model-id string; ours is
  // always an object, and only objects can key a WeakMap.
  if (model && typeof model === 'object') collectors.set(model, collector)
}

export function getSplashLogprobsCollector(model: unknown): SplashLogprobsCollector | undefined {
  return model && typeof model === 'object' ? collectors.get(model) : undefined
}

/** Mirrors `collector` into the live viewer of `threadId` from now on. */
export function bindSplashLogprobsToThread(model: unknown, threadId: string): void {
  const collector = getSplashLogprobsCollector(model)
  if (!collector) return
  collector.liveKey = threadId
  useSplashLiveLogprobs.getState().setLive(threadId, collector.tokens)
}

/** Valid `{ token, logprob }` entries of one OpenAI-style chunk or body. */
export function extractChunkLogprobs(chunk: unknown): TokenLogprob[] {
  const choices = (chunk as { choices?: unknown } | null | undefined)?.choices
  if (!Array.isArray(choices) || choices.length === 0) return []
  const content = (choices[0] as { logprobs?: { content?: unknown } | null })?.logprobs?.content
  if (!Array.isArray(content)) return []
  return content.filter(
    (t): t is TokenLogprob =>
      t != null &&
      typeof (t as TokenLogprob).token === 'string' &&
      typeof (t as TokenLogprob).logprob === 'number' &&
      Number.isFinite((t as TokenLogprob).logprob)
  )
}

export function appendToCollector(
  collector: SplashLogprobsCollector,
  tokens: TokenLogprob[]
): void {
  if (tokens.length === 0) return
  collector.tokens.push(...tokens)
  if (collector.liveKey) {
    useSplashLiveLogprobs.getState().setLive(collector.liveKey, collector.tokens)
  }
}

/* ------------------------------------------------------------------ */
/* Saved form                                                          */
/* ------------------------------------------------------------------ */

/** Tokens kept per message; longer replies keep their first part only. */
export const MAX_SAVED_TOKENS = 2048
/** Alternatives are kept only where the model hesitated (p below this). */
export const KEEP_ALTERNATIVES_BELOW = 0.9
const MAX_ALTERNATIVES = 5

/**
 * What is stored in message metadata: `[token, logprob, alternatives?]`
 * tuples with logprobs rounded to 3 decimals. A confident token's
 * alternatives carry almost no information, so they are dropped; this keeps a
 * long reply to tens of kilobytes instead of hundreds.
 */
export interface SavedLogprobs {
  v: 1
  t: Array<[string, number] | [string, number, Array<[string, number]>]>
  /** Tokens dropped past MAX_SAVED_TOKENS. */
  truncated?: number
}

const round3 = (n: number) => Math.round(n * 1000) / 1000

export function compactLogprobs(tokens: TokenLogprob[]): SavedLogprobs {
  const kept = tokens.slice(0, MAX_SAVED_TOKENS)
  const t: SavedLogprobs['t'] = kept.map((tok) => {
    const alts =
      Math.exp(tok.logprob) < KEEP_ALTERNATIVES_BELOW && tok.top_logprobs?.length
        ? tok.top_logprobs
            .slice(0, MAX_ALTERNATIVES)
            .map((a) => [a.token, round3(a.logprob)] as [string, number])
        : null
    return alts ? [tok.token, round3(tok.logprob), alts] : [tok.token, round3(tok.logprob)]
  })
  const dropped = tokens.length - kept.length
  return dropped > 0 ? { v: 1, t, truncated: dropped } : { v: 1, t }
}

/**
 * Reads logprobs saved in message metadata: the compact form above, or the
 * plain `TokenLogprob[]` array that Jane 0.9.2/0.9.3 wrote.
 */
export function readSavedLogprobs(
  value: unknown
): { tokens: TokenLogprob[]; truncated: number } | null {
  if (Array.isArray(value)) {
    const tokens = value.filter(
      (t): t is TokenLogprob =>
        t != null && typeof t.token === 'string' && typeof t.logprob === 'number'
    )
    return tokens.length ? { tokens, truncated: 0 } : null
  }
  const saved = value as Partial<SavedLogprobs> | null | undefined
  if (!saved || saved.v !== 1 || !Array.isArray(saved.t)) return null
  const tokens: TokenLogprob[] = []
  for (const entry of saved.t) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string' || typeof entry[1] !== 'number') {
      continue
    }
    const alts = Array.isArray(entry[2])
      ? entry[2]
          .filter((a) => Array.isArray(a) && typeof a[0] === 'string' && typeof a[1] === 'number')
          .map(([token, logprob]) => ({ token, logprob }))
      : undefined
    tokens.push(alts ? { token: entry[0], logprob: entry[1], top_logprobs: alts } : { token: entry[0], logprob: entry[1] })
  }
  return tokens.length ? { tokens, truncated: Number(saved.truncated) || 0 } : null
}
