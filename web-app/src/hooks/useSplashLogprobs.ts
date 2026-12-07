import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'

export interface TopTokenLogprob {
  token: string
  logprob: number
}

export interface TokenLogprob {
  token: string
  logprob: number
  top_logprobs?: TopTokenLogprob[]
}

interface SplashLogprobsState {
  /** Whether to request `logprobs: true` + `top_logprobs` from Splash and show the viewer. */
  enabled: boolean
  topLogprobs: number
  /** Latest streamed logprobs from the most recent Splash completion (in-memory). */
  latest: TokenLogprob[]
  /** Captured logprobs keyed by assistant message ID (in-memory, bounded). */
  byMessageId: Record<string, TokenLogprob[]>
  setEnabled: (enabled: boolean) => void
  setTopLogprobs: (n: number) => void
  startStream: () => void
  appendTokens: (tokens: TokenLogprob[]) => void
  attachLatestToMessage: (messageId: string) => void
}

const MAX_STORED_MESSAGES = 30

export const useSplashLogprobs = create<SplashLogprobsState>()(
  persist(
    (set, get) => ({
      enabled: false,
      topLogprobs: 5,
      latest: [],
      byMessageId: {},

      setEnabled: (enabled) => set({ enabled }),
      setTopLogprobs: (n) => set({ topLogprobs: Math.max(0, Math.min(20, Math.round(n))) }),

      startStream: () => set({ latest: [] }),

      appendTokens: (tokens) => {
        if (!tokens.length) return
        set((state) => ({ latest: [...state.latest, ...tokens] }))
      },

      attachLatestToMessage: (messageId) => {
        const current = get().latest
        if (!messageId || !current.length) return
        set((state) => {
          const next = { ...state.byMessageId, [messageId]: current }
          const keys = Object.keys(next)
          while (keys.length > MAX_STORED_MESSAGES) {
            const oldest = keys.shift()
            if (oldest) delete next[oldest]
          }
          return { byMessageId: next, latest: [] }
        })
      },
    }),
    {
      name: 'jane-splash-logprobs',
      storage: createJSONStorage(() => localStorage),
      partialize: (s) => ({ enabled: s.enabled, topLogprobs: s.topLogprobs }),
    }
  )
)
