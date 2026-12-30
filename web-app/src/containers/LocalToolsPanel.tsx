import { toast } from 'sonner'
import { useEffect, useState } from 'react'
import { Check, Download, ExternalLink, Loader, Play, RotateCw, Square } from 'lucide-react'
import { torCheckConnection } from '@janhq/tauri-plugin-torsearch-api'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { openExternalUrl } from '@/lib/externalLink'
import { cn } from '@/lib/utils'
import { useLocalRuntimes } from '@/hooks/useLocalRuntimes'
import { LOCAL_TOOL_IDS, useLocalTools, type LocalToolId } from '@/hooks/useLocalTools'

const TOOL_META: Record<LocalToolId, { name: string; logo: string; manualUrl: string }> = {
  ollama: {
    name: 'Ollama',
    logo: '/images/model-provider/ollama.svg',
    manualUrl: 'https://ollama.com/download',
  },
  lmstudio: {
    name: 'LM Studio CLI',
    logo: '/images/model-provider/lmstudio.svg',
    manualUrl: 'https://lmstudio.ai/docs/developer/core/headless_llmster',
  },
  splash: {
    name: 'Splash',
    logo: '/images/model-provider/splash.svg',
    manualUrl: 'https://github.com/incoai/splash/releases/latest',
  },
  hf: {
    name: 'Hugging Face CLI',
    logo: '/images/model-provider/huggingface.svg',
    manualUrl: 'https://huggingface.co/docs/huggingface_hub/guides/cli',
  },
  tor: {
    name: 'Tor Daemon',
    logo: '/images/model-provider/tor.svg',
    manualUrl: 'https://www.torproject.org/download/tor/',
  },
}

/**
 * Ollama, the LM Studio CLI and the Hugging Face CLI: whether each is on this
 * machine, and a one-click install for the ones that are not.
 */
export function LocalToolsPanel({
  className,
  compact,
  only,
}: {
  className?: string
  /** Fewer words, for the first-run wizard. */
  compact?: boolean
  /** Show a single tool, e.g. inside that runtime's card. */
  only?: LocalToolId
}) {
  const detect = useLocalTools((s) => s.detect)
  const detecting = useLocalTools((s) => s.detecting)
  const detectedAt = useLocalTools((s) => s.detectedAt)

  useEffect(() => {
    if (!detecting && detectedAt === null) void detect()
  }, [detect, detecting, detectedAt])

  return (
    <ul className={cn('flex flex-col gap-2', className)} data-testid="local-tools">
      {(only ? [only] : LOCAL_TOOL_IDS.filter((id) => id !== 'splash' || IS_MACOS)).map((id) => (
        <ToolRow key={id} id={id} compact={compact} checking={detectedAt === null} />
      ))}
    </ul>
  )
}

function ToolRow({
  id,
  compact,
  checking,
}: {
  id: LocalToolId
  compact?: boolean
  checking: boolean
}) {
  const { t } = useTranslation()
  const meta = TOOL_META[id]
  const status = useLocalTools((s) => s.tools[id])
  const job = useLocalTools((s) => s.installs[id])
  const install = useLocalTools((s) => s.install)
  const start = useLocalTools((s) => s.start)
  const stop = useLocalTools((s) => s.stop)
  const runtimeRunning = useLocalRuntimes((s) =>
    id === 'hf' || id === 'tor' ? null : s.runtimes[id].running
  )
  const [torRunning, setTorRunning] = useState<boolean | null>(null)
  const [starting, setStarting] = useState(false)
  const [stopping, setStopping] = useState(false)

  useEffect(() => {
    if (id !== 'tor') return
    let cancelled = false
    void torCheckConnection()
      .then((res) => {
        if (!cancelled) setTorRunning(res.connected)
      })
      .catch(() => {
        if (!cancelled) setTorRunning(false)
      })
    return () => {
      cancelled = true
    }
  }, [id, status?.installed])

  const running = id === 'tor' ? torRunning : runtimeRunning

  const installing = job?.state === 'installing'
  const installed = Boolean(status?.installed)
  const canStart = id !== 'hf' && installed && running === false
  const canStopTor = id === 'tor' && installed && running === true

  const onStart = async () => {
    if (id === 'hf') return
    setStarting(true)
    try {
      await start(id)
      if (id === 'tor') {
        const res = await torCheckConnection().catch(() => null)
        setTorRunning(Boolean(res?.connected))
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setStarting(false)
    }
  }

  const onStopTor = async () => {
    if (id !== 'tor') return
    setStopping(true)
    try {
      await stop('tor')
      setTorRunning(false)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setStopping(false)
    }
  }

  return (
    <li
      className="flex flex-col gap-2 rounded-lg border border-border/60 px-4 py-3"
      data-testid={`local-tool-${id}`}
    >
      <div className="flex items-center gap-3">
        <img src={meta.logo} alt="" className="size-7 shrink-0 rounded-md" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-medium text-foreground">{meta.name}</span>
            {compact && !installed && !checking && (
              <span className="shrink-0 rounded border border-border/60 px-1.5 py-px text-[10px] uppercase tracking-wider text-muted-foreground">
                {t('jane:tools.optional')}
              </span>
            )}
            {status?.version && (
              <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                v{status.version}
              </span>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            {checking
              ? t('jane:tools.checking')
              : installed
                ? running === true
                  ? t('jane:tools.running')
                  : running === false
                    ? t('jane:tools.installedStopped')
                    : t('jane:tools.installed')
                : compact
                  ? t(`jane:tools.short.${id}`)
                  : t(`jane:tools.desc.${id}`)}
          </p>
        </div>
        <div className="shrink-0">
          {checking ? (
            <Loader className="size-4 animate-spin text-muted-foreground" />
          ) : installing ? (
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Loader className="size-3.5 animate-spin" />
              {t('jane:tools.installing')}
            </span>
          ) : canStart ? (
            <Button size="sm" variant="outline" disabled={starting} onClick={() => void onStart()}>
              {starting ? <Loader className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
              {t('jane:tools.start')}
            </Button>
          ) : canStopTor ? (
            <Button size="sm" variant="outline" disabled={stopping} onClick={() => void onStopTor()}>
              {stopping ? <Loader className="size-3.5 animate-spin" /> : <Square className="size-3.5" />}
              {t('common:stop')}
            </Button>
          ) : installed ? (
            <span className="flex items-center gap-1 text-xs text-green-700 dark:text-green-400">
              <Check className="size-3.5" />
              {t('jane:tools.ready')}
            </span>
          ) : status?.can_install === false ? (
            <Button size="sm" variant="outline" onClick={() => openExternalUrl(meta.manualUrl)}>
              <ExternalLink className="size-3.5" />
              {t('jane:tools.howTo')}
            </Button>
          ) : job?.state === 'error' ? (
            <Button size="sm" variant="outline" onClick={() => void install(id)}>
              <RotateCw className="size-3.5" />
              {t('jane:tools.retry')}
            </Button>
          ) : (
            <Button size="sm" onClick={() => void install(id)}>
              <Download className="size-3.5" />
              {t('jane:tools.install')}
            </Button>
          )}
        </div>
      </div>

      {installing && (
        <div className="flex flex-col gap-1">
          {job.percent != null && <Progress value={job.percent} />}
          <p className="truncate font-mono text-[11px] text-muted-foreground" title={job.log.at(-1)}>
            {job.log.at(-1) ?? t('jane:tools.starting')}
          </p>
        </div>
      )}
      {job?.state === 'error' && (
        <div className="flex flex-col gap-1 text-xs">
          <p className="break-words text-destructive">{job.error}</p>
          <button
            type="button"
            className="self-start text-muted-foreground underline underline-offset-2 hover:text-foreground"
            onClick={() => openExternalUrl(meta.manualUrl)}
          >
            {t('jane:tools.manual')}
          </button>
        </div>
      )}
      {job?.state === 'done' && id !== 'hf' && running === false && (
        <p className="text-xs text-muted-foreground">{t('jane:tools.waitingServer')}</p>
      )}
    </li>
  )
}
