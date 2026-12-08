import { memo, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useSplashLiveLogprobs } from '@/hooks/useSplashLogprobs'
import { readSavedLogprobs, type TokenLogprob } from '@/lib/splashLogprobs'
import { useTranslation } from '@/i18n/react-i18next-compat'

function probColor(prob: number): string {
  if (prob >= 0.8) return 'bg-emerald-500/15 text-emerald-900 dark:text-emerald-200 border-emerald-500/30'
  if (prob >= 0.4) return 'bg-amber-500/15 text-amber-900 dark:text-amber-200 border-amber-500/30'
  return 'bg-rose-500/15 text-rose-900 dark:text-rose-200 border-rose-500/30'
}

function formatTooltip(t: TokenLogprob): string {
  const pct = (Math.exp(t.logprob) * 100).toFixed(1)
  const lines = [`"${t.token}"  ${pct}%  (logprob ${t.logprob.toFixed(3)})`]
  if (t.top_logprobs && t.top_logprobs.length > 0) {
    lines.push('---')
    for (const alt of t.top_logprobs) {
      lines.push(`"${alt.token}"  ${(Math.exp(alt.logprob) * 100).toFixed(1)}%  (${alt.logprob.toFixed(3)})`)
    }
  }
  return lines.join('\n')
}

export const TokenLogprobsView = memo(function TokenLogprobsView({
  metadata,
  isStreaming,
  threadId,
}: {
  metadata?: Record<string, unknown>
  isStreaming?: boolean
  threadId?: string
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  // Subscribing to `count` re-renders as tokens stream into the shared array.
  const liveCount = useSplashLiveLogprobs((s) =>
    isStreaming && threadId ? (s.live[threadId]?.count ?? 0) : 0
  )
  const live = isStreaming && threadId ? useSplashLiveLogprobs.getState().live[threadId] : undefined
  const saved = useMemo(() => readSavedLogprobs(metadata?.logprobs), [metadata?.logprobs])
  const tokens: TokenLogprob[] | null = isStreaming
    ? live
      ? live.tokens.slice(0, liveCount)
      : null
    : (saved?.tokens ?? null)
  const truncated = isStreaming ? 0 : (saved?.truncated ?? 0)

  if (!tokens || tokens.length === 0) return null

  const avgProb =
    tokens.reduce((acc, t) => acc + Math.exp(t.logprob), 0) / tokens.length

  return (
    <div className="mt-2 rounded-md border border-border/60 bg-muted/20 text-xs">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-muted-foreground hover:text-foreground"
      >
        <span className="flex items-center gap-1.5 font-medium">
          {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          {t('jane:runtimes.splashLogprobs')}
          <span className="font-mono text-[11px] font-normal text-muted-foreground">
            ({t('jane:runtimes.logprobsSummary', {
              count: tokens.length,
              avg: (avgProb * 100).toFixed(1),
            })}
            {truncated > 0 ? ` · ${t('jane:runtimes.logprobsTruncated', { count: truncated })}` : ''})
          </span>
        </span>
      </button>
      {open && (
        <div className="flex flex-wrap gap-0.5 border-t border-border/50 px-2.5 py-2 font-mono leading-relaxed">
          {tokens.map((tok, i) => {
            const prob = Math.exp(tok.logprob)
            const display = tok.token.replace(/\n/g, '↵\n')
            return (
              <span
                key={i}
                title={formatTooltip(tok)}
                className={cn(
                  'rounded border px-1 py-0.25 whitespace-pre-wrap cursor-default',
                  probColor(prob)
                )}
              >
                {display}
              </span>
            )
          })}
        </div>
      )}
    </div>
  )
})
