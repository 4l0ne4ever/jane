import { memo } from 'react'
import { cn, getProviderLogo } from '@/lib/utils'
import { useLocalTools } from '@/hooks/useLocalTools'
import { useTranslation } from '@/i18n/react-i18next-compat'
import {
  BUILT_IN_ENGINES,
  ENGINE_LABELS,
  type EngineId,
  type EngineOption,
} from '@/lib/modelEngines'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip'

/**
 * "Run with": the engines that read a model's format, the ones that cannot
 * run it on this machine shown disabled with the reason.
 */
export const EngineChooser = memo(function EngineChooser({
  options,
  value,
  onChange,
  className,
}: {
  options: readonly EngineOption[]
  value: EngineId
  onChange: (engine: EngineId) => void
  className?: string
}) {
  const { t } = useTranslation()
  const tools = useLocalTools((s) => s.tools)
  // An engine that cannot read the format at all is not a choice worth showing.
  const shown = options.filter((o) => o.block !== 'format')
  return (
    <div className={cn('flex flex-col gap-2', className)}>
      <div className="flex flex-wrap items-center gap-1.5" role="radiogroup" aria-label={t('jane:engines.runWith')}>
        <span className="text-sm font-medium text-foreground mr-1">{t('jane:engines.runWith')}</span>
        {shown.map(({ engine, block }) => {
          const builtIn = BUILT_IN_ENGINES.includes(engine)
          const installed = builtIn || Boolean(tools[engine as 'ollama' | 'lmstudio' | 'splash']?.installed)
          const selected = engine === value
          const chip = (
            <button
              key={engine}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={block !== null}
              onClick={() => onChange(engine)}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors',
                selected
                  ? 'border-primary bg-primary/10 text-foreground'
                  : 'border-border text-muted-foreground hover:bg-secondary/60',
                block !== null && 'opacity-45 cursor-not-allowed hover:bg-transparent'
              )}
            >
              <img src={getProviderLogo(engine)} alt="" className="size-3.5 rounded-sm" />
              <span className="font-medium">{ENGINE_LABELS[engine]}</span>
              {builtIn ? (
                <span className="text-[10px] opacity-70">{t('jane:engines.builtIn')}</span>
              ) : !installed && block === null ? (
                <span className="text-[10px] opacity-70">{t('jane:engines.notInstalled')}</span>
              ) : null}
            </button>
          )
          if (block === null) return chip
          return (
            <TooltipProvider key={engine}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span>{chip}</span>
                </TooltipTrigger>
                <TooltipContent className="max-w-72">
                  {t(`jane:engines.block.${block}`, { engine: ENGINE_LABELS[engine] })}
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          )
        })}
      </div>
      <p className="text-xs text-muted-foreground">{t('jane:engines.runWithHint')}</p>
    </div>
  )
})
