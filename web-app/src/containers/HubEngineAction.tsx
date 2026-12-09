import { memo, useMemo, type ReactNode } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { Loader } from 'lucide-react'
import { route } from '@/constants/routes'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { useLocalTools } from '@/hooks/useLocalTools'
import { jobPercent, useLocalRuntimes } from '@/hooks/useLocalRuntimes'
import { useJaneCopy, useLocatedCopies, useModelCopies } from '@/hooks/useModelCopies'
import type { LocateRequest } from '@/lib/engineLinks'
import { engineDownloadKey, findEngineModel, type HubVariantRef } from '@/lib/engineActions'
import { useEngineRunner } from '@/hooks/useEngineRunner'
import { BUILT_IN_ENGINES, ENGINE_LABELS, type EngineBlock, type EngineId } from '@/lib/modelEngines'
import { planVariant } from '@/lib/variantEnginePlan'
import { formatBytes } from '@/lib/utils'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip'

export interface HubEngineActionProps {
  engine: EngineId
  block: EngineBlock | null
  variantRef: HubVariantRef
  /** What the Hub lists for the file: finds it among other apps' copies. */
  sha256?: string
  sizeBytes?: number
  /** The id Jane's own engine keeps the model under (downloaded or imported). */
  janeId: string
  /** Whether Jane's own engine has it under `janeId`. */
  janeHas: boolean
  /** Jane's usual download / progress / "New chat" cell, for its own engines. */
  builtInCell: ReactNode
}

/** A variant row's action for the engine chosen in "Run with". */
export const HubEngineAction = memo(function HubEngineAction(props: HubEngineActionProps) {
  const { engine, block, variantRef, janeId, janeHas, builtInCell } = props
  const { t } = useTranslation()
  const navigate = useNavigate()
  const builtIn = BUILT_IN_ENGINES.includes(engine)
  const janeEngine = variantRef.format === 'gguf' ? 'llamacpp' : 'mlx'
  const tool = useLocalTools((s) => (builtIn ? undefined : s.tools[engine as 'ollama' | 'lmstudio' | 'splash']))
  const listed = useLocalRuntimes((s) =>
    engine === 'ollama' || engine === 'splash' ? s.runtimes[engine].models : null
  )
  const jobKey = engine === 'ollama' || engine === 'lmstudio' ? engineDownloadKey(engine, variantRef) : null
  const job = useLocalRuntimes((s) => (jobKey ? s.jobs[jobKey] : undefined))

  const request = useMemo<LocateRequest | null>(
    () =>
      block
        ? null
        : {
            repoId: variantRef.repoId,
            format: variantRef.format,
            fileName: variantRef.fileName,
            sha256: props.sha256,
            sizeBytes: props.sizeBytes,
          },
    [block, variantRef.repoId, variantRef.format, variantRef.fileName, props.sha256, props.sizeBytes]
  )
  const copies = useLocatedCopies(request)
  const janeCopy = useJaneCopy(janeEngine, janeHas && !builtIn ? janeId : null)
  const invalidate = useModelCopies((s) => s.invalidate)

  const engineModelId = builtIn
    ? janeHas
      ? janeId
      : null
    : listed
      ? findEngineModel(engine, variantRef, listed.map((m) => m.id))
      : null
  const plan = useMemo(
    () =>
      planVariant({
        engine,
        block,
        installed: builtIn || Boolean(tool?.installed),
        engineModelId,
        janeCopy,
        copies: copies ?? [],
        sizeBytes: props.sizeBytes ?? null,
      }),
    [engine, block, builtIn, tool?.installed, engineModelId, janeCopy, copies, props.sizeBytes]
  )

  const label = ENGINE_LABELS[engine]
  const { busy, openModel, add, download } = useEngineRunner(engine, variantRef, {
    janeId,
    onChanged: () => invalidate(request ?? undefined),
  })

  if (plan.kind === 'blocked') {
    return (
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="text-xs text-muted-foreground">{t('jane:engines.unsupported')}</span>
          </TooltipTrigger>
          <TooltipContent className="max-w-72">
            {t(`jane:engines.block.${plan.block}`, { engine: label })}
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    )
  }
  if (plan.kind === 'needsInstall') {
    return (
      <Button size="sm" variant="outline" onClick={() => navigate({ to: route.localRuntimes })}>
        {t('jane:engines.install', { engine: label })}
      </Button>
    )
  }
  // Jane's own engines keep their usual cell (download, progress, New chat)
  // unless a copy elsewhere can be imported instead of downloaded.
  // (A copy Jane saved under another id is ready too: chat with it.)
  if (builtIn && plan.kind !== 'link' && !(plan.kind === 'ready' && !janeHas)) {
    return <>{builtInCell}</>
  }
  if (copies === null && plan.kind === 'download') {
    return <span className="text-xs text-muted-foreground">{t('jane:engines.checking')}</span>
  }
  if (job?.state === 'running') {
    return (
      <div className="flex items-center justify-end gap-2">
        <Progress value={jobPercent(job)} className="w-12" />
        <span className="text-xs text-muted-foreground">{Math.round(jobPercent(job))}%</span>
      </div>
    )
  }
  if (plan.kind === 'ready') {
    return (
      <Button size="sm" disabled={busy} onClick={() => void openModel(plan.modelId, plan.path)}>
        {busy && <Loader className="size-3.5 animate-spin" />}
        {t('jane:engines.use')}
      </Button>
    )
  }
  if (plan.kind === 'link') {
    return (
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void add(plan.source)}>
              {busy && <Loader className="size-3.5 animate-spin" />}
              {engine === 'splash' ? t('jane:engines.runShared') : t('jane:engines.addShared')}
            </Button>
          </TooltipTrigger>
          <TooltipContent className="max-w-72">
            {t('jane:engines.addSharedTitle', {
              engine: label,
              source: t(`jane:engines.source.${plan.source.from}`),
            })}
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    )
  }
  return (
    <Button size="sm" variant="outline" disabled={busy} onClick={() => void download()}>
      {busy && <Loader className="size-3.5 animate-spin" />}
      {engine === 'splash' ? t('jane:engines.downloadAndRun') : t('jane:engines.downloadWith')}
      {plan.bytes ? <span className="opacity-60 font-mono text-[11px]">{formatBytes(plan.bytes)}</span> : null}
    </Button>
  )
})
