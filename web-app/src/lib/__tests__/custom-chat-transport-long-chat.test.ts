import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest'
import type { UIMessage } from '@ai-sdk/react'
import type * as ProviderCaps from '@/lib/providerCaps'

// Capture what the chat sends and what it asks to summarize.
const streamTextCalls: Array<Record<string, unknown>> = []
const generateTextCalls: Array<Record<string, unknown>> = []
const summary = vi.hoisted(() => ({ text: 'SUMMARY: the user researched HCIA-AI banks.' as string | Error, failures: [] as Error[] }))
const streamed = vi.hoisted(() => ({ error: null as string | null, parts: [] as unknown[] }))
const startMetadata: unknown[] = []

const h = vi.hoisted(() => ({
  disabledTools: [] as string[],
  servers: ['srv'] as string[],
  getRelevantTools: vi.fn(),
  getModelProps: vi.fn(),
  assistantParameters: null as Record<string, unknown> | null,
  providerId: 'openai',
  serviceHub: null as unknown,
  predefinedRemote: false,
}))

const mcpService = {
  getTools: vi.fn(async () => []),
  getToolsForServers: vi.fn(async () => []),
  getServerSummaries: vi.fn(async () =>
    h.servers.map((name) => ({ name, capabilities: [], description: '' }))
  ),
}

h.serviceHub = {
  mcp: () => mcpService,
  rag: () => ({ getTools: async () => [] }),
}

vi.mock('ai', async () => {
  const actual = await vi.importActual<typeof import('ai')>('ai')
  return {
    ...actual,
    generateText: async (args: Record<string, unknown>) => {
      generateTextCalls.push(args)
      const failure = summary.failures.shift()
      if (failure) throw failure
      if (summary.text instanceof Error) throw summary.text
      return { text: summary.text }
    },
    streamText: (args: Record<string, unknown>) => {
      streamTextCalls.push(args)
      return {
        toUIMessageStream: (opts?: {
          messageMetadata?: (o: { part: { type: string } }) => unknown
          onError?: (e: unknown) => string
          onFinish?: (o: Record<string, unknown>) => void
        }) => {
          if (streamed.error) {
            opts?.onError?.(new Error(streamed.error))
            opts?.onFinish?.({ isAborted: false, responseMessage: { parts: streamed.parts } })
          }
          startMetadata.push(
            opts?.messageMetadata?.({ part: { type: 'start' } })
          )
          return new ReadableStream({
            start(controller) {
              controller.close()
            },
          })
        },
      }
    },
  }
})

const provider = {
  provider: 'openai',
  active: true,
  api_key: 'k',
  models: [{ id: 'gpt', capabilities: ['tools'] }],
  settings: [] as Array<{ key: string; controller_props: { value: boolean } }>,
}
const selectedModel = { id: 'gpt', capabilities: ['tools'] }

vi.mock('@/hooks/useServiceHub', () => ({
  useServiceStore: { getState: () => ({ serviceHub: h.serviceHub }) },
}))
vi.mock('@/hooks/useToolAvailable', () => ({
  useToolAvailable: {
    getState: () => ({ getDisabledTools: () => h.disabledTools }),
  },
}))
vi.mock('@/hooks/useModelProvider', () => ({
  useModelProvider: {
    getState: () => ({
      selectedModel,
      selectedProvider: h.providerId,
      getProviderByName: () => provider,
    }),
  },
}))
vi.mock('@/hooks/useAssistant', () => ({
  useAssistant: {
    getState: () => ({
      currentAssistant: h.assistantParameters
        ? { parameters: h.assistantParameters }
        : null,
    }),
  },
}))
vi.mock('@/hooks/useThreads', () => ({
  useThreads: { getState: () => ({ threads: {} }) },
}))
vi.mock('@/hooks/useAttachments', () => ({
  useAttachments: { getState: () => ({ enabled: false }) },
}))
vi.mock('@/hooks/useMCPServers', () => ({
  useMCPServers: {
    getState: () => ({ settings: { enableSmartToolRouting: true } }),
  },
}))
// Every getState() setter is a no-op; unknown reads (currentStreamThreadId)
// resolve to undefined. No extension contributes tools.
vi.mock('@/hooks/useAppState', () => ({
  useAppState: {
    getState: () =>
      new Proxy(
        {},
        {
          get: (_target, key) =>
            key === 'extensionTools' ? [] : () => undefined,
        }
      ),
  },
}))
vi.mock('sonner', () => ({
  toast: { loading: vi.fn(), success: vi.fn(), error: vi.fn(), dismiss: vi.fn() },
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => []) }))
vi.mock('@janhq/tauri-plugin-llamacpp-api', () => ({
  getLoadedModels: vi.fn(async () => ['llama-local']),
  unloadLlamaModel: vi.fn(),
}))
vi.mock('@/lib/llamacppRouterProps', () => ({
  getLlamacppExtension: () => ({ getModelProps: h.getModelProps }),
}))
vi.mock('@/lib/mcp-orchestrator', () => ({
  mcpOrchestrator: { getRelevantTools: h.getRelevantTools },
}))
vi.mock('@/lib/mcp-router-model-filter', () => ({
  isRouterModelSelectable: () => false,
}))
vi.mock('@/lib/reasoningProviderOptions', () => ({
  buildReasoningProviderOptions: () => undefined,
}))
vi.mock('@/lib/providerCaps', async (importOriginal) => ({
  ...(await importOriginal<typeof ProviderCaps>()),
  isPredefinedRemoteProvider: () => h.predefinedRemote,
  getProviderApiType: () => 'openai',
}))
vi.mock('../model-factory', () => ({
  ModelFactory: { createModel: vi.fn(async () => ({ modelId: 'gpt' })) },
}))

import { CustomChatTransport } from '../custom-chat-transport'

const user = (id: string, text: string): UIMessage =>
  ({ id, role: 'user', parts: [{ type: 'text', text }] }) as UIMessage
const assistant = (id: string, text: string): UIMessage =>
  ({ id, role: 'assistant', parts: [{ type: 'text', text }] }) as UIMessage

async function drain(stream: ReadableStream): Promise<void> {
  const reader = stream.getReader()
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const { done } = await reader.read()
    if (done) break
  }
}

const send = (transport: CustomChatTransport, messages: UIMessage[]) =>
  transport.sendMessages({
    chatId: 'thread-1',
    messages,
    abortSignal: undefined,
    trigger: 'submit-message',
    messageId: undefined,
  })

import {
  SUMMARIZER_SYSTEM,
  SUMMARIZE_INSTRUCTION,
  SUMMARY_INPUT_TOKENS,
  clearEngineCapacity,
  noteEngineCapacity,
  resetCapacityRetries,
  takeCapacityRetry,
} from '../longChatCompaction'

const big = (n: number) => 'x'.repeat(n)
// estimateTokens: 3.5 characters a token. Ten turns of ~35K tokens each.
const longChat = (): UIMessage[] => {
  const out: UIMessage[] = []
  for (let i = 0; i < 10; i++) {
    out.push(user(`u${i}`, `question ${i}`))
    out.push(assistant(`a${i}`, big(120_000)))
  }
  return out
}
const sentText = (call: Record<string, unknown>) => JSON.stringify(call.messages)

describe('CustomChatTransport long-chat compaction', () => {
  beforeEach(() => {
    streamTextCalls.length = 0
    generateTextCalls.length = 0
    summary.text = 'SUMMARY: the user researched HCIA-AI banks.'
    summary.failures = []
    streamed.error = null
    streamed.parts = []
    clearEngineCapacity()
    resetCapacityRetries('thread-1')
    localStorage.clear()
    h.getRelevantTools.mockReset()
    h.getRelevantTools.mockResolvedValue([])
  })

  it('leaves a chat under 300K tokens as it is', async () => {
    const transport = new CustomChatTransport('sys', 'thread-1')
    await drain(await send(transport, [user('u1', 'hello')]))
    expect(generateTextCalls).toHaveLength(0)
  })

  it('summarizes the oldest turns past 300K tokens and keeps the summary for the next turns', async () => {
    const transport = new CustomChatTransport('sys', 'thread-1')
    const chat = [...longChat(), user('u10', 'alo')]
    await drain(await send(transport, chat))

    expect(generateTextCalls).toHaveLength(1)
    const asked = generateTextCalls[0]
    // Asked with the old turns condensed, without the chat's system prompt
    // and tools, so summarizing does not re-read the whole chat.
    expect(asked.system).toBe(SUMMARIZER_SYSTEM)
    expect(asked.tools).toBeUndefined()
    const askedMessages = asked.messages as Array<{ role: string; content: string }>
    expect(askedMessages[0].content).toContain('question 0')
    expect(askedMessages[askedMessages.length - 1].role).toBe('user')
    expect(askedMessages[askedMessages.length - 1].content).toContain(SUMMARIZE_INSTRUCTION)
    const askedChars = askedMessages.reduce((a, m) => a + m.content.length, 0)
    expect(askedChars / 3.5).toBeLessThanOrEqual(SUMMARY_INPUT_TOKENS + 1000)

    const sent = sentText(streamTextCalls[0])
    expect(sent).toContain('SUMMARY: the user researched HCIA-AI banks.')
    expect(sent).not.toContain('question 0')
    expect(sent).toContain('alo')
    const firstTurns = streamTextCalls[0].messages as Array<{ role: string }>
    expect(firstTurns[0].role).toBe('user')
    expect(firstTurns[1].role).toBe('assistant')

    // The next turn sends the same summary, without asking for another one.
    await drain(
      await send(transport, [...chat, assistant('a10', 'hi'), user('u11', 'and then?')])
    )
    expect(generateTextCalls).toHaveLength(1)
    const next = streamTextCalls[1].messages as unknown[]
    expect(JSON.stringify(next.slice(0, 2))).toBe(
      JSON.stringify((streamTextCalls[0].messages as unknown[]).slice(0, 2))
    )
  })

  it('compacts a chat the engine counts past 300K even when it is estimated under', async () => {
    // ~240K tokens by characters, the engine reported 330K after the last answer.
    const chat: UIMessage[] = []
    for (let i = 0; i < 8; i++) {
      chat.push(user(`u${i}`, `question ${i}`))
      chat.push(assistant(`a${i}`, big(105_000)))
    }
    chat[chat.length - 1] = {
      ...chat[chat.length - 1],
      metadata: { contextTokens: 330_000 },
    } as UIMessage
    const transport = new CustomChatTransport('sys', 'thread-1')
    await drain(await send(transport, [...chat, user('u8', 'alo')]))
    expect(generateTextCalls).toHaveLength(1)
    expect(sentText(streamTextCalls[0])).not.toContain('question 0')
  })

  it('fits a chat to what Splash said it holds now, long before 300K', async () => {
    // ~60K tokens; Splash said it holds 31K for this chat.
    const chat: UIMessage[] = []
    for (let i = 0; i < 6; i++) {
      chat.push(user(`u${i}`, `question ${i}`))
      chat.push(assistant(`a${i}`, big(35_000)))
    }
    noteEngineCapacity('thread-1', 31_423)
    try {
      const transport = new CustomChatTransport('sys', 'thread-1')
      await drain(await send(transport, [...chat, user('u6', 'alo')]))
      expect(generateTextCalls).toHaveLength(1)
      const asked = generateTextCalls[0].messages as Array<{ content: string }>
      const askedTokens = asked.reduce((a, m) => a + m.content.length, 0) / 3.5
      expect(askedTokens).toBeLessThan(31_423)
      const sent = sentText(streamTextCalls[0])
      expect(sent).not.toContain('question 0')
      expect(sent.length / 3.5).toBeLessThan(31_423)
    } finally {
      clearEngineCapacity()
    }
  })

  it('sends the chat in full when summarizing fails', async () => {
    summary.text = new Error('engine busy')
    const transport = new CustomChatTransport('sys', 'thread-1')
    await drain(await send(transport, [...longChat(), user('u10', 'alo')]))
    expect(sentText(streamTextCalls[0])).toContain('question 0')
  })

  describe('on Splash, with a window under 300K', () => {
    beforeEach(() => {
      h.providerId = 'splash'
      h.assistantParameters = { max_context_tokens: 100_000 }
    })
    afterEach(() => {
      h.providerId = 'openai'
      h.assistantParameters = null
    })
    // ~10K tokens a turn.
    const turns = (n: number): UIMessage[] =>
      Array.from({ length: n }, (_, i) => [
        user(`u${i}`, `question ${i}`),
        assistant(`a${i}`, big(35_000)),
      ]).flat()

    it('summarizes once and sends the same start on the next turns', async () => {
      const transport = new CustomChatTransport('sys', 'thread-1')
      const chat = [...turns(9), user('u9', 'alo')]
      await drain(await send(transport, chat))
      expect(generateTextCalls).toHaveLength(1)
      expect(generateTextCalls[0].providerOptions).toEqual({ splash: { reasoningEffort: 'none' } })
      const sent = sentText(streamTextCalls[0])
      expect(sent).toContain('SUMMARY')
      expect(sent).not.toContain('question 0')
      expect(sent).toContain('alo')

      for (let i = 0; i < 2; i++) {
        chat.push(assistant(`b${i}`, 'short'), user(`v${i}`, 'more'))
        await drain(await send(transport, chat))
      }
      expect(generateTextCalls).toHaveLength(1)
      const first = streamTextCalls[0].messages as unknown[]
      const last = streamTextCalls[2].messages as unknown[]
      expect(last.slice(0, first.length)).toEqual(first)
    })

    it('does not compact again over a size reported before the cut', async () => {
      const transport = new CustomChatTransport('sys', 'thread-1')
      const chat = turns(9)
      chat[chat.length - 1] = {
        ...chat[chat.length - 1],
        metadata: { contextTokens: 95_000 },
      } as UIMessage
      chat.push(user('u9', 'alo'))
      await drain(await send(transport, chat))
      await drain(await send(transport, chat))
      expect(generateTextCalls).toHaveLength(1)
    })

    it('cuts the oldest turns short when no summary can be written', async () => {
      summary.text = new Error('engine busy')
      const transport = new CustomChatTransport('sys', 'thread-1')
      await drain(await send(transport, [...turns(12), user('u12', 'alo')]))
      const sent = sentText(streamTextCalls[0])
      expect(sent.length / 3.5).toBeLessThan(100_000)
      expect(sent).toContain('alo')
      // Not kept: the next turn asks for a real one.
      expect(localStorage.length).toBe(0)
    })

    it('asks again, smaller, when the summary itself is refused', async () => {
      summary.failures = [
        new Error('prompt does not fit in the SSD cache: 50000 tokens > 20000 tokens it holds for this request now'),
      ]
      const transport = new CustomChatTransport('sys', 'thread-1')
      await drain(await send(transport, [...turns(9), user('u9', 'alo')]))
      expect(generateTextCalls).toHaveLength(2)
      const size = (c: Record<string, unknown>) => JSON.stringify(c.messages).length / 3.5
      expect(size(generateTextCalls[1])).toBeLessThan(20_000)
      expect(sentText(streamTextCalls[0]).length / 3.5).toBeLessThan(20_000)
      expect(sentText(streamTextCalls[0])).toContain('SUMMARY')
    })

    it('sends a refused turn again a few times, then stops', async () => {
      streamed.error =
        "prompt does not fit in this server's memory: 90000 tokens > 40000 tokens it holds for this request now; shorten the conversation"
      // What a refusal in the middle of the stream leaves on the message.
      streamed.parts = [{ type: 'step-start' }]
      const transport = new CustomChatTransport('sys', 'thread-1')
      let retries = 0
      for (let i = 0; i < 6; i++) {
        await drain(await send(transport, [user('u1', 'hello')]))
        if (!takeCapacityRetry('thread-1')) break
        retries++
      }
      expect(retries).toBe(2)
    })
  })
})
