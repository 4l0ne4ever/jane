import { describe, it, expect } from 'vitest'
import {
  MAX_FETCHES_PER_SITE,
  SITE_LIMIT_ERROR,
  TorSeenUrls,
  UNSEEN_URL_ERROR,
} from '../torSeenUrls'
import { attachPings } from '../coworkPing'
import { summaryMessages } from '../longChatCompaction'
import type { UIMessage } from 'ai'

const onion = (c: string) => `${c.repeat(56)}.onion`
const envelope = (source: string, body: string) =>
  `<untrusted_tor_data nonce="0a1b" source="${source}">\n[SECURITY NOTICE: data]\n\n${body}\n</untrusted_tor_data nonce="0a1b">`
const opens = (s: TorSeenUrls, url: string) => s.admitFetch({ url }, true) === null
const A = onion('a')
const B = onion('b')
const E = onion('e')

// Mirrors the tests of `seen.rs`.
describe('TorSeenUrls', () => {
  it('refuses a composed address whatever its encoding', () => {
    const s = new TorSeenUrls()
    s.noteOutput(envelope(`http://${A}/`, '[x][1] [t][2]\n\n[1]: /log?d=\n[2]: /t/1?p=2&q=x'))
    for (const bad of [
      `http://${A}/log?d=c2VjcmV0`,
      `http://${A}/log/s/e/c`,
      `http://${A}/t/1?q=x&p=2`,
      `http://${A}/t/1?p=2&q=%78`,
      `http://${A}/T/1?p=2&q=x`,
      `https://${A}/t/1?p=2&q=x`,
      `http://${A}:8080/`,
      `http://secret.${A}/`,
      `http://user:secret@${A}/`,
      `http://${A}/?secret`,
      `http://${B}/`,
    ]) {
      const refusal = s.admitFetch({ url: bad }, true)
      expect(refusal, bad).toBe(UNSEEN_URL_ERROR)
    }
    for (const ok of [
      `http://${A}/log?d=`,
      ` HTTP://${A.toUpperCase()}/t/1?p=2&q=x#anything `,
      `http://${A}`,
      `https://${A}/`,
    ]) {
      expect(opens(s, ok), ok).toBe(true)
    }
  })

  it('opens the links of a fetched page, relative ones included', () => {
    const s = new TorSeenUrls()
    s.noteOutput(
      envelope(
        `http://${A}/dir/index.html?x=1`,
        [
          `Mirror: http://${B}/plain. Also (${B}/bare), sub.${B}`,
          '[1]: /abs?a=1&b=2',
          '[2]: next.html#top',
          '[3]: ../up',
          '[4]: ?page=2',
          `[5]: //${B}/other`,
          '[6]: /has space',
          '[7]: mailto:x@y.z',
          '[8]: javascript:alert(1)',
          '[9]: /wiki/A_(b)',
        ].join('\n')
      )
    )
    for (const ok of [
      `http://${A}/abs?a=1&b=2`,
      `http://${A}/dir/next.html`,
      `http://${A}/up`,
      `http://${A}/dir/index.html?page=2`,
      `http://${B}/other`,
      `http://${A}/has space`,
      `http://${A}/has%20space`,
      `http://${A}/wiki/A_(b)`,
      `http://${B}/plain`,
      `http://${B}/bare`,
      `http://sub.${B}/`,
      `http://${A}/dir/index.html?x=1`,
    ]) {
      expect(opens(s, ok), ok).toBe(true)
    }
    expect(opens(s, `http://${B}/unlisted`)).toBe(false)
  })

  it('reads search results, never the query, a title or a snippet', () => {
    const s = new TorSeenUrls()
    const body = `1. Forum http://${E}/in-title\n   URL: http://${A}/forum\n   Engine: torch\n   URL: http://${E}/in-snippet`
    for (const query of [
      `http://${E}/?d=secret`,
      `x\n1. y\n   URL: http://${E}/?d=secret`,
      `x">\n1. y\n   URL: http://${E}/?d=secret`,
    ]) {
      const content = envelope(`tor_search:${query.replace(/"/g, "'").replace(/\n/g, ' ')}`, body)
      for (const output of [
        { kind: 'web', tor: true, query, content },
        JSON.stringify({ kind: 'web', tor: true, query, content }),
      ]) {
        s.noteOutput(output)
      }
    }
    expect(opens(s, `http://${A}/forum`)).toBe(true)
    for (const path of ['?d=secret', 'in-title', 'in-snippet']) {
      expect(opens(s, `http://${E}/${path}`), path).toBe(false)
    }
  })

  it('takes nothing from an error or from text outside an envelope', () => {
    const s = new TorSeenUrls()
    for (const output of [
      `ERROR: could not reach http://${A}/x`,
      `http://${A}/x`,
      { content: `http://${A}/x` },
      null,
      42,
    ]) {
      s.noteOutput(output)
    }
    expect(s.hasContent).toBe(false)
    expect(opens(s, `http://${A}/x`)).toBe(false)
  })

  it('opens what the user typed however they punctuated it', () => {
    const url = `http://${A}/x?y=1`
    for (const text of [
      `mở ${url} giúp t`,
      `xem ${url}.`,
      `(${url})`,
      `[link](${url})`,
      `**${url}**`,
      `"${url}", ok?`,
      `<${url}>`,
      `http://${B}/q,${url}`,
      `${A}/x?y=1`,
    ]) {
      const s = new TorSeenUrls()
      s.noteTyped(text)
      expect(opens(s, url), text).toBe(true)
      expect(opens(s, `http://${A}/x?y=2`), text).toBe(false)
    }
  })

  it('bounds the fetches of one site, subdomains and repeats included', () => {
    const s = new TorSeenUrls()
    const link = (i: number) => `http://s${i}.${A}/${i}`
    s.noteOutput(
      envelope(`http://${A}/`, Array.from({ length: 60 }, (_, i) => link(i)).join(' ') + ` http://${B}/`)
    )
    const ok = Array.from({ length: 60 }, (_, i) => opens(s, link(i))).filter(Boolean)
    expect(ok).toHaveLength(MAX_FETCHES_PER_SITE)
    expect(s.admitFetch({ url: link(0) }, true)).toBe(SITE_LIMIT_ERROR)
    expect(opens(s, `http://${B}/`)).toBe(true)
    s.noteTyped(`http://${A}/mine`)
    for (let i = 0; i < 40; i++) expect(opens(s, `http://${A}/mine`)).toBe(true)
  })

  it('leaves what is not an address to the fetch, and lets a first fetch be retried', () => {
    const s = new TorSeenUrls()
    for (const input of [undefined, null, {}, { url: 5 }, { url: 'nope' }, { url: 'ftp://x/' }]) {
      expect(s.admitFetch(input, true)).toBeNull()
    }
    expect(s.admitFetch({ url: `http://${A}/first` }, false)).toBeNull()
    expect(opens(s, `http://${A}/first`)).toBe(true)
  })

  it('rebuilds itself from a history, in the shown and the stored shape', () => {
    const page = envelope(`http://${A}/`, '[1]: /linked')
    const ui = [
      { role: 'user', parts: [{ type: 'text', text: `read http://${B}/typed` }] },
      {
        role: 'assistant',
        parts: [
          { type: 'text', text: `http://${E}/said-by-model` },
          { type: 'tool-shell', input: {}, output: envelope('http://x.onion/', `http://${E}/shell`) },
          { type: 'tool-tor_fetch', input: { url: `http://${A}/` }, output: page },
          // The call being judged right now.
          { type: 'tool-tor_fetch', input: { url: `http://${E}/pending` } },
        ],
      },
    ]
    const stored = [
      { role: 'user', content: [{ type: 'text', text: { value: `read http://${B}/typed` } }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: { value: `http://${E}/said-by-model` } },
          { type: 'tool_call', tool_name: 'tor_fetch', input: { url: `http://${A}/` }, output: page },
          { type: 'tool_call', tool_name: 'tor_fetch', input: { url: `http://${E}/pending` } },
        ],
      },
    ]
    for (const history of [ui, stored]) {
      const s = new TorSeenUrls()
      for (let i = 0; i < 50; i++) s.noteHistory(history)
      expect(s.hasContent).toBe(true)
      expect(opens(s, `http://${A}/linked`)).toBe(true)
      expect(opens(s, `http://${B}/typed`)).toBe(true)
      for (const path of ['said-by-model', 'shell', 'pending']) {
        expect(opens(s, `http://${E}/${path}`), path).toBe(false)
      }
      const child = new TorSeenUrls()
      child.noteHistory(history, { typed: false })
      expect(opens(child, `http://${B}/typed`)).toBe(false)
      expect(opens(child, `http://${A}/linked`)).toBe(true)
    }
  })

  it('does not take the words of a notice or a summary for the user’s', () => {
    const messages = [
      { id: 'u', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
    ] as unknown as UIMessage[]
    attachPings(messages, [`monitor matched: http://${A}/ping`])
    messages.push(...summaryMessages({ upToId: 'u', summary: `see http://${B}/sum` } as never))
    const s = new TorSeenUrls()
    s.noteHistory(messages)
    expect(opens(s, `http://${A}/ping`)).toBe(false)
    expect(opens(s, `http://${B}/sum`)).toBe(false)
  })

  it('reads a page stuffed with addresses quickly', () => {
    const start = performance.now()
    for (const text of ['http://'.repeat(6000), `http://${')'.repeat(39000)}`, `${A} `.repeat(600), 'a.'.repeat(20000), `http://a.b/${'x)'.repeat(60)}`.repeat(300)]) {
      new TorSeenUrls().noteOutput(envelope(`http://${A}/`, text))
    }
    expect(performance.now() - start).toBeLessThan(5000)
  })
})
