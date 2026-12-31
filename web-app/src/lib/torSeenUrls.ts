/**
 * Which addresses `tor_fetch` may open once a conversation holds Tor content.
 *
 * A hostile page can talk the model into fetching an address with the user's
 * data encoded in it. No filter knows every encoding, and a person asked to
 * approve such an address cannot tell it from an ordinary one. So only an
 * address that already stood in the conversation as written is opened: a
 * `tor_search` result, a link on a fetched page, or something the user typed.
 *
 * The port of `src-tauri/plugins/tauri-plugin-torsearch/src/seen.rs`, which the
 * CLI and `jan mcp serve` use; keep the two in step.
 */

/** Fetches of one site per conversation, addresses the user typed aside. */
export const MAX_FETCHES_PER_SITE = 30

export const UNSEEN_URL_ERROR =
  'Refusing tor_fetch URL: once Tor content is in the conversation, only an address that already appeared in it, exactly as written, is opened: a tor_search result, a link on a page fetched with tor_fetch, or one the user typed. This address is none of these. Do not edit or build addresses; use a listed one, or ask the user to paste the address into the chat.'

export const SITE_LIMIT_ERROR =
  'Refusing tor_fetch URL: this site has reached the limit of fetches for one conversation, which bounds what a page can learn from the choice of links. Work with what was read, or ask the user to paste the exact address into the chat.'

/** The longest address a fetch accepts (`MAX_URL_LEN` in Rust). */
const MAX_URL_LEN = 2048
/** Characters of candidate addresses read out of one text (see Rust). */
const TEXT_BUDGET = 1_000_000

/** The form two spellings of one request share, without the fragment. */
function canonical(url: string, base?: URL): URL | null {
  try {
    const parsed = new URL(url.trim(), base)
    if (!/^https?:$/.test(parsed.protocol) || !parsed.hostname) return null
    parsed.hash = ''
    return parsed
  } catch {
    return null
  }
}

/** Last two labels, so an onion's subdomains share one budget. */
const siteOf = (url: URL): string =>
  url.hostname.replace(/\.+$/, '').split('.').slice(-2).join('.')

const isFrontPage = (url: URL): boolean =>
  url.pathname === '/' &&
  !url.href.includes('?') &&
  !url.port &&
  !url.username &&
  !url.password

/** The address `text` starts with, at each place it may end. */
function ends(text: string): string[] {
  const whole = /^[^\s<>"`]*/.exec(text.slice(0, MAX_URL_LEN + 1))![0]
  const out = [whole]
  for (let i = 1; i < whole.length && out.length <= 16; i++) {
    if (")]}|,;'*!".includes(whole[i])) out.push(whole.slice(0, i))
  }
  for (const candidate of [...out]) {
    let end = candidate.length
    while (end > 0 && '.,:;!?)]}\'*_~|»”’…'.includes(candidate[end - 1])) end--
    if (end < candidate.length) out.push(candidate.slice(0, end))
  }
  return out
}

class UrlSet {
  private urls = new Set<string>()
  private hosts = new Set<string>()

  add(url: URL | null): void {
    if (!url) return
    this.hosts.add(url.hostname)
    this.urls.add(url.href)
  }

  has(url: URL): boolean {
    return (
      this.urls.has(url.href) ||
      (isFrontPage(url) && this.hosts.has(url.hostname))
    )
  }

  addText(text: string): void {
    let budget = TEXT_BUDGET
    for (const m of text.matchAll(/https?:\/\//gi)) {
      for (const candidate of ends(text.slice(m.index, m.index + MAX_URL_LEN + 1))) {
        budget -= candidate.length
        if (budget < 0) return
        this.add(canonical(candidate))
      }
    }
    const bare = /(?:[a-z0-9-]{1,63}\.){0,4}[a-z2-7]{56}\.onion/gi
    for (const m of text.matchAll(bare)) {
      // Not the tail of a longer name or of an address handled above.
      if (m.index > 0 && /[\p{L}\p{N}\-./@:%=]/u.test(text[m.index - 1])) continue
      for (const candidate of ends(text.slice(m.index, m.index + MAX_URL_LEN + 1))) {
        budget -= candidate.length
        if (budget < 0) return
        this.add(canonical(`http://${candidate}`))
        this.add(canonical(`https://${candidate}`))
      }
    }
  }
}

/** Source and body of an untrusted-data envelope; null for anything else. */
function openEnvelope(content: string): { source: string; body: string } | null {
  const at = content.indexOf('\n')
  if (at < 0) return null
  const head = /^<untrusted_tor_data nonce="[^"]*" source="(.*)">$/.exec(
    content.slice(0, at)
  )
  return head ? { source: head[1], body: content.slice(at + 1) } : null
}

type ToolCallRecord = { name: string; input: unknown; output: unknown }

const parseJson = (value: unknown): unknown => {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

/**
 * The tool calls of a message, in either shape one is kept in: a UI message's
 * `tool-<name>` parts, or a stored thread message's `tool_call` content.
 */
export function toolCallsOf(message: unknown): ToolCallRecord[] {
  if (!message || typeof message !== 'object') return []
  const m = message as { parts?: unknown; content?: unknown }
  const items = [
    ...(Array.isArray(m.parts) ? m.parts : []),
    ...(Array.isArray(m.content) ? m.content : []),
  ]
  const calls: ToolCallRecord[] = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const p = item as Record<string, unknown>
    const type = typeof p.type === 'string' ? p.type : ''
    const name =
      type === 'tool_call'
        ? p.tool_name
        : type.startsWith('tool-')
          ? type.slice('tool-'.length)
          : p.toolName
    if (typeof name !== 'string') continue
    calls.push({ name, input: p.input, output: p.output })
  }
  return calls
}

/** What the user typed in a message; '' when something else wrote it. */
function typedText(message: unknown): string {
  const m = message as {
    role?: unknown
    id?: unknown
    parts?: unknown
    content?: unknown
  } | null
  if (m?.role !== 'user') return ''
  // A long chat's summary: the model wrote it (`summaryMessages`).
  if (typeof m.id === 'string' && m.id.startsWith('long-chat-summary-')) return ''
  if (typeof m.content === 'string') return m.content
  const items = Array.isArray(m.parts)
    ? m.parts
    : Array.isArray(m.content)
      ? m.content
      : []
  return items
    .map((item) => {
      const text = (item as { text?: unknown } | null)?.text
      const value =
        typeof text === 'string'
          ? text
          : (text as { value?: unknown } | undefined)?.value
      // Notes the run folds in carry shell and subagent output (`attachPings`).
      return typeof value === 'string'
        ? value.replace(/<SYSTEM>[\s\S]*?(?:<\/SYSTEM>|$)/g, ' ')
        : ''
    })
    .join('\n')
}

export class TorSeenUrls {
  private listed = new UrlSet()
  private typed = new UrlSet()
  private fetches = new Map<string, number>()
  private read = false

  /** Whether Tor content has been read in this conversation. */
  get hasContent(): boolean {
    return this.read
  }

  /** Text the user typed. Never pass text a model wrote. */
  noteTyped(text: string): void {
    this.typed.addText(text)
  }

  /** The user's own answers to an `ask`; its options are the model's words. */
  noteAskAnswer(output: unknown): void {
    const answers = parseJson(output)
    if (!Array.isArray(answers)) return
    for (const answer of answers) {
      const typed = (answer as { custom_input?: unknown } | null)?.custom_input
      if (typeof typed === 'string') this.noteTyped(typed)
    }
  }

  /** What a Tor tool returned, as the model reads it. */
  noteOutput(output: unknown): void {
    const direct = typeof output === 'string' ? openEnvelope(output) : null
    if (direct) return this.noteEnvelope(direct.source, direct.body)
    // `tor_search` returns an object holding the envelope, or its JSON. The
    // query beside it is the model's own text and is not read.
    const content = (parseJson(output) as { content?: unknown } | null | undefined)
      ?.content
    const inner = typeof content === 'string' ? openEnvelope(content) : null
    if (inner) this.noteEnvelope(inner.source, inner.body)
  }

  private noteEnvelope(source: string, body: string): void {
    this.read = true
    if (source.startsWith('tor_search:')) {
      for (const m of body.matchAll(/^\d+\. .*\n {3}URL: (.+)$/gm)) {
        this.listed.add(canonical(m[1]))
      }
      return
    }
    const base = canonical(source)
    if (!base) return
    // `[3]: /thread/5`, as the page wrote it.
    for (const m of body.matchAll(/^\[\d+\]: (.+)$/gm)) {
      this.listed.add(canonical(m[1], base))
    }
    this.listed.add(base)
    this.listed.addText(body)
  }

  /**
   * Take in a conversation's history. `typed: false` for a subagent's, whose
   * `user` message is the parent model's. Safe to repeat on the same history.
   */
  noteHistory(
    messages: readonly unknown[],
    { typed = true }: { typed?: boolean } = {}
  ): void {
    const past = new Map<string, number>()
    for (const message of messages) {
      if (typed) {
        const text = typedText(message)
        if (text) this.noteTyped(text)
      }
      for (const call of toolCallsOf(message)) {
        if (call.name === 'ask' && typed) this.noteAskAnswer(call.output)
        if (call.name !== 'tor_search' && call.name !== 'tor_fetch') continue
        // Still pending: the call being judged is in the history already.
        if (call.output == null) continue
        this.noteOutput(call.output)
        const url = (parseJson(call.input) as { url?: unknown } | null)?.url
        const parsed = typeof url === 'string' ? canonical(url) : null
        if (parsed && call.name === 'tor_fetch') {
          past.set(siteOf(parsed), (past.get(siteOf(parsed)) ?? 0) + 1)
        }
      }
    }
    for (const [site, n] of past) {
      this.fetches.set(site, Math.max(this.fetches.get(site) ?? 0, n))
    }
  }

  /**
   * Admit one `tor_fetch`: null, or why not. With `enforce` off (no Tor content
   * read yet, or the guard switched off) it is only recorded.
   */
  admitFetch(input: unknown, enforce: boolean): string | null {
    const raw = (input as { url?: unknown } | null | undefined)?.url
    const url = typeof raw === 'string' ? canonical(raw) : null
    // Not an address at all: the fetch itself reports that.
    if (!url) return null
    const typed = this.typed.has(url)
    if (enforce && !typed && !this.listed.has(url)) return UNSEEN_URL_ERROR
    if (!typed) {
      const count = this.fetches.get(siteOf(url)) ?? 0
      if (enforce && count >= MAX_FETCHES_PER_SITE) return SITE_LIMIT_ERROR
      this.fetches.set(siteOf(url), count + 1)
    }
    // Sent once, so sending it again tells nobody anything: a retry works.
    this.listed.add(url)
    return null
  }
}
