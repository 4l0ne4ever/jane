import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import type { TokenLogprob } from '@/lib/splashLogprobs'

export type { TokenLogprob, TopTokenLogprob } from '@/lib/splashLogprobs'

interface SplashLogprobsSettings {
  /** Whether to request `logprobs: true` + `top_logprobs` from Splash and show the viewer. */
  enabled: boolean
  topLogprobs: number
  setEnabled: (enabled: boolean) => void
  setTopLogprobs: (n: number) => void
}

/** The user's Token logprobs settings, persisted. */
export const useSplashLogprobs = create<SplashLogprobsSettings>()(
  persist(
    (set) => ({
      enabled: false,
      topLogprobs: 5,
      setEnabled: (enabled) => set({ enabled }),
      setTopLogprobs: (n) => set({ topLogprobs: Math.max(0, Math.min(20, Math.round(n))) }),
    }),
    {
      name: 'jane-splash-logprobs',
      storage: createJSONStorage(() => localStorage),
      partialize: (s) => ({ enabled: s.enabled, topLogprobs: s.topLogprobs }),
    }
  )
)

interface LiveLogprobs {
  /** The turn's collector array; grows in place while the reply streams. */
  tokens: TokenLogprob[]
  /** Length at the last update, so subscribers re-render as tokens arrive. */
  count: number
}

interface SplashLiveLogprobsState {
  /** Logprobs of the reply streaming right now, per thread. */
  live: Record<string, LiveLogprobs>
  setLive: (threadId: string, tokens: TokenLogprob[]) => void
  clearLive: (threadId: string) => void
}

/**
 * Streaming logprobs, in memory only. Kept apart from the persisted settings:
 * it changes on every streamed token, and a persisted store would write
 * localStorage that often.
 */
export const useSplashLiveLogprobs = create<SplashLiveLogprobsState>()((set, get) => ({
  live: {},
  setLive: (threadId, tokens) =>
    set((state) => ({
      live: { ...state.live, [threadId]: { tokens, count: tokens.length } },
    })),
  clearLive: (threadId) => {
    if (!(threadId in get().live)) return
    set((state) => {
      const next = { ...state.live }
      delete next[threadId]
      return { live: next }
    })
  },
}))
