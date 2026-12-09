import { describe, it, expect } from 'vitest'
import { citableWebSources, citationUrlKey } from '@/lib/citation-parser'

describe('citationUrlKey', () => {
  it('matches across scheme, host case and a trailing slash', () => {
    const key = citationUrlKey('https://blog.rust-lang.org/2026/11/27/Rust-1.100.1/')
    expect(citationUrlKey('http://Blog.Rust-Lang.org/2026/11/27/Rust-1.100.1')).toBe(key)
    expect(citationUrlKey('blog.rust-lang.org/2026/11/27/Rust-1.100.1')).toBe(key)
    expect(citationUrlKey('https://blog.rust-lang.org/2026/11/27/Rust-1.100.1#top')).toBe(key)
  })

  it('keeps the path case and the query, which name different pages', () => {
    expect(citationUrlKey('https://a.com/Page')).not.toBe(citationUrlKey('https://a.com/page'))
    expect(citationUrlKey('https://a.com/p?id=1')).not.toBe(citationUrlKey('https://a.com/p?id=2'))
  })

  it('refuses anything that is not http(s)', () => {
    expect(citationUrlKey('javascript:alert(1)')).toBeNull()
    expect(citationUrlKey('file:///etc/passwd')).toBeNull()
    expect(citationUrlKey('mailto:a@b.com')).toBeNull()
    expect(citationUrlKey('https://[bad')).toBeNull()
  })
})

describe('citableWebSources', () => {
  it('maps each key to the address the tool returned, first one winning', () => {
    const sources = citableWebSources([
      'https://example.com/a/',
      undefined,
      'http://EXAMPLE.com/a',
      'not a url at all ::',
      'https://example.com/b',
    ])
    expect(sources.get(citationUrlKey('example.com/a')!)).toBe('https://example.com/a/')
    expect(sources.get(citationUrlKey('https://example.com/b')!)).toBe('https://example.com/b')
    expect(sources.size).toBe(2)
  })
})
