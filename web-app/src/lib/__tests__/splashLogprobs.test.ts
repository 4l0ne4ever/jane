import { describe, it, expect, beforeEach, vi } from 'vitest'

// The persisted store reads localStorage when it is created, before any test runs.
vi.hoisted(() => {
  const data = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, String(v)),
      removeItem: (k: string) => void data.delete(k),
      clear: () => data.clear(),
      key: (i: number) => [...data.keys()][i] ?? null,
      get length() {
        return data.size
      },
    },
  })
})
import {
  appendToCollector,
  bindSplashLogprobsToThread,
  compactLogprobs,
  createSplashLogprobsCollector,
  extractChunkLogprobs,
  getSplashLogprobsCollector,
  KEEP_ALTERNATIVES_BELOW,
  MAX_SAVED_TOKENS,
  readSavedLogprobs,
  registerSplashLogprobsCollector,
  type TokenLogprob,
} from '../splashLogprobs'
import { useSplashLiveLogprobs, useSplashLogprobs } from '@/hooks/useSplashLogprobs'
import { splashLogprobsExtractor, withSplashLogprobsRequest } from '../model-factory'

const tok = (token: string, p: number, alts: [string, number][] = []): TokenLogprob => ({
  token,
  logprob: Math.log(p),
  top_logprobs: alts.map(([t, ap]) => ({ token: t, logprob: Math.log(ap) })),
})

beforeEach(() => {
  useSplashLogprobs.setState({ enabled: false, topLogprobs: 5 })
  useSplashLiveLogprobs.setState({ live: {} })
})

describe('extractChunkLogprobs', () => {
  it('reads OpenAI-style stream chunks and skips malformed entries', () => {
    const chunk = {
      choices: [
        {
          logprobs: {
            content: [
              { token: 'Hi', logprob: -0.1 },
              { token: 'x', logprob: 'nope' },
              null,
              { token: '!', logprob: Number.NaN },
            ],
          },
        },
      ],
    }
    expect(extractChunkLogprobs(chunk)).toEqual([{ token: 'Hi', logprob: -0.1 }])
    expect(extractChunkLogprobs({ choices: [] })).toEqual([])
    expect(extractChunkLogprobs(null)).toEqual([])
  })
})

describe('per-turn collectors', () => {
  it('keeps two concurrent turns apart and mirrors each to its own thread', () => {
    const modelA = {}
    const modelB = {}
    const a = createSplashLogprobsCollector()
    const b = createSplashLogprobsCollector()
    registerSplashLogprobsCollector(modelA, a)
    registerSplashLogprobsCollector(modelB, b)
    bindSplashLogprobsToThread(modelA, 'thread-a')
    bindSplashLogprobsToThread(modelB, 'thread-b')

    appendToCollector(a, [tok('one', 0.9)])
    appendToCollector(b, [tok('uno', 0.5), tok('dos', 0.4)])
    appendToCollector(a, [tok('two', 0.8)])

    expect(getSplashLogprobsCollector(modelA)?.tokens.map((t) => t.token)).toEqual(['one', 'two'])
    expect(getSplashLogprobsCollector(modelB)?.tokens.map((t) => t.token)).toEqual(['uno', 'dos'])
    const live = useSplashLiveLogprobs.getState().live
    expect(live['thread-a'].count).toBe(2)
    expect(live['thread-b'].count).toBe(2)

    useSplashLiveLogprobs.getState().clearLive('thread-a')
    expect(useSplashLiveLogprobs.getState().live['thread-a']).toBeUndefined()
    expect(useSplashLiveLogprobs.getState().live['thread-b'].count).toBe(2)
  })

  it('ignores a model-id string, which cannot carry a collector', () => {
    registerSplashLogprobsCollector('some-model', createSplashLogprobsCollector())
    expect(getSplashLogprobsCollector('some-model')).toBeUndefined()
  })

  it('collects through the stream extractor wired into the Splash model', () => {
    const collector = createSplashLogprobsCollector()
    const stream = splashLogprobsExtractor(collector).createStreamExtractor()
    stream.processChunk({ choices: [{ logprobs: { content: [{ token: 'a', logprob: -1 }] } }] })
    stream.processChunk({ choices: [{ delta: { content: 'b' } }] })
    stream.processChunk({ choices: [{ logprobs: { content: [{ token: 'c', logprob: -2 }] } }] })
    expect(collector.tokens.map((t) => t.token)).toEqual(['a', 'c'])
    expect(stream.buildMetadata()).toBeUndefined()
  })
})

describe('withSplashLogprobsRequest', () => {
  const body = JSON.stringify({ model: 'm', messages: [], stream: true })

  it('adds logprobs to chat completions only while enabled', async () => {
    const inner = vi.fn(async () => new Response('{}'))
    const wrapped = withSplashLogprobsRequest(inner as unknown as typeof fetch)

    await wrapped('http://127.0.0.1:8000/v1/chat/completions', { method: 'POST', body })
    expect(JSON.parse(inner.mock.calls[0][1].body)).not.toHaveProperty('logprobs')

    useSplashLogprobs.setState({ enabled: true, topLogprobs: 3 })
    await wrapped('http://127.0.0.1:8000/v1/chat/completions', { method: 'POST', body })
    const sent = JSON.parse(inner.mock.calls[1][1].body)
    expect(sent.logprobs).toBe(true)
    expect(sent.top_logprobs).toBe(3)
    expect(sent.model).toBe('m')

    // Other endpoints and non-JSON bodies pass through untouched.
    await wrapped('http://127.0.0.1:8000/v1/models', { method: 'POST', body })
    expect(inner.mock.calls[2][1].body).toBe(body)
    await wrapped('http://127.0.0.1:8000/v1/chat/completions', { method: 'POST', body: 'not json' })
    expect(inner.mock.calls[3][1].body).toBe('not json')
  })

  it('omits top_logprobs when set to 0', async () => {
    useSplashLogprobs.setState({ enabled: true, topLogprobs: 0 })
    const inner = vi.fn(async () => new Response('{}'))
    await withSplashLogprobsRequest(inner as unknown as typeof fetch)(
      'http://127.0.0.1:8000/v1/chat/completions',
      { method: 'POST', body }
    )
    const sent = JSON.parse(inner.mock.calls[0][1].body)
    expect(sent.logprobs).toBe(true)
    expect(sent).not.toHaveProperty('top_logprobs')
  })
})

describe('saved logprobs', () => {
  it('round-trips, keeping alternatives only where the model hesitated', () => {
    const confident = tok('The', 0.99, [['A', 0.005]])
    const unsure = tok(' cat', 0.4, [[' dog', 0.3], [' cow', 0.1]])
    const saved = compactLogprobs([confident, unsure])
    expect(saved.truncated).toBeUndefined()
    expect(saved.t[0]).toHaveLength(2)
    expect(saved.t[1]).toHaveLength(3)

    const read = readSavedLogprobs(JSON.parse(JSON.stringify(saved)))!
    expect(read.tokens.map((t) => t.token)).toEqual(['The', ' cat'])
    expect(read.tokens[0].top_logprobs).toBeUndefined()
    expect(read.tokens[1].top_logprobs?.map((a) => a.token)).toEqual([' dog', ' cow'])
    expect(read.tokens[1].logprob).toBeCloseTo(Math.log(0.4), 3)
    expect(Math.exp(read.tokens[1].logprob)).toBeLessThan(KEEP_ALTERNATIVES_BELOW)
  })

  it('caps very long replies and says how much was dropped', () => {
    const many = Array.from({ length: MAX_SAVED_TOKENS + 10 }, (_, i) => tok(`t${i}`, 0.95))
    const saved = compactLogprobs(many)
    expect(saved.t).toHaveLength(MAX_SAVED_TOKENS)
    expect(saved.truncated).toBe(10)
    expect(readSavedLogprobs(saved)?.truncated).toBe(10)
  })

  it('stays far smaller than the raw form', () => {
    const many = Array.from({ length: 1000 }, (_, i) =>
      tok(`tok${i}`, 0.97, [['a', 0.01], ['b', 0.01], ['c', 0.005], ['d', 0.003], ['e', 0.001]])
    )
    const raw = JSON.stringify(many).length
    const compact = JSON.stringify(compactLogprobs(many)).length
    expect(compact).toBeLessThan(raw / 5)
  })

  it('still reads the plain array Jane 0.9.2/0.9.3 saved', () => {
    const legacy = [{ token: 'Hi', logprob: -0.2, top_logprobs: [{ token: 'Yo', logprob: -2 }] }]
    expect(readSavedLogprobs(legacy)).toEqual({ tokens: legacy, truncated: 0 })
    expect(readSavedLogprobs(undefined)).toBeNull()
    expect(readSavedLogprobs({ v: 2, t: [] })).toBeNull()
  })
})
