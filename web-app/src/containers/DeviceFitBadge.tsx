import { memo } from 'react'
import { cn } from '@/lib/utils'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { useDeviceFit } from '@/hooks/useDeviceProfile'
import type { DeviceFit, InferenceEngineId, ModelWeightFormat } from '@/lib/deviceProfile'
import { useTranslation } from '@/i18n/react-i18next-compat'

const STYLES: Record<Exclude<DeviceFit, 'unknown'>, string> = {
  smooth:
    'bg-green-500/12 text-green-700 dark:text-green-400 border-green-500/30',
  ok: 'bg-yellow-500/12 text-yellow-700 dark:text-yellow-400 border-yellow-500/30',
  heavy: 'bg-red-500/12 text-red-700 dark:text-red-400 border-red-500/30',
}

const DOTS: Record<Exclude<DeviceFit, 'unknown'>, string> = {
  smooth: 'bg-green-500',
  ok: 'bg-yellow-500',
  heavy: 'bg-red-500',
}

interface DeviceFitBadgeProps {
  modelBytes: number | null | undefined
  /** The model's name or id: a mixture-of-experts model (e.g. 35B-A3B) decodes much faster than its size. */
  modelName?: string | null
  ctxLength?: number
  /** Active inference engine for the primary pill estimate (defaults to llama.cpp). */
  engine?: InferenceEngineId
  /** Weight format filter so only compatible engines are shown in the breakdown. */
  format?: ModelWeightFormat
  /** Only these engines in the breakdown: the ones that can run the model. */
  engines?: readonly InferenceEngineId[]
  /** Hide the tok/s estimate (for tight rows). */
  compact?: boolean
  className?: string
}

export const DeviceFitBadge = memo(function DeviceFitBadge({
  modelBytes,
  modelName,
  ctxLength,
  engine,
  format,
  engines,
  compact,
  className,
}: DeviceFitBadgeProps) {
  const { t } = useTranslation()
  const activeEngine: InferenceEngineId = engine ?? 'llamacpp'
  const { fit, tokensPerSecond, engineSpeeds: allSpeeds } = useDeviceFit(
    modelBytes,
    ctxLength,
    activeEngine,
    format,
    modelName
  )
  const engineSpeeds = engines ? allSpeeds.filter((s) => engines.includes(s.engine)) : allSpeeds
  if (fit === 'unknown') return null

  const tps = tokensPerSecond != null ? Math.max(1, Math.round(tokensPerSecond)) : null
  const tooltipKey =
    fit === 'smooth'
      ? 'jane:fit.tooltipSmooth'
      : fit === 'ok'
        ? 'jane:fit.tooltipOk'
        : 'jane:fit.tooltipHeavy'

  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            data-testid="device-fit-badge"
            data-fit={fit}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap',
              STYLES[fit],
              className
            )}
          >
            <span className={cn('size-1.5 rounded-full', DOTS[fit])} />
            {t(`jane:fit.${fit}`)}
            {!compact && tps != null && (
              <span className="opacity-70 font-mono">
                {t('jane:fit.tps', { tps })}
              </span>
            )}
          </span>
        </TooltipTrigger>
        <TooltipContent className="max-w-72">
          <p>{t(tooltipKey, { tps: tps ?? '?' })}</p>
          {engineSpeeds.length > 1 && (
            <div className="mt-2 pt-2 border-t border-border/40 space-y-1">
              <p className="text-[10px] uppercase tracking-wide opacity-70">
                {t('jane:fit.byEngine')}
              </p>
              <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 text-[11px]">
                {engineSpeeds.map((item) => {
                  const rounded = Math.max(1, Math.round(item.tokensPerSecond))
                  const isActive = item.engine === activeEngine
                  return (
                    <div
                      key={item.engine}
                      className={cn(
                        'contents',
                        isActive ? 'font-semibold' : 'opacity-80'
                      )}
                    >
                      <span className="truncate">
                        {item.label}
                        {item.calibrated ? ` (${t('jane:fit.measured')})` : ''}
                      </span>
                      <span className="font-mono text-right">
                        {t('jane:fit.tps', { tps: rounded })}
                      </span>
                    </div>
                  )
                })}
              </div>
            </div>
          )}
          {engineSpeeds.some((item) => !item.calibrated) && engineSpeeds.length > 1 && (
            <p className="mt-1.5 opacity-70">{t('jane:fit.uncalibratedNote')}</p>
          )}
          <p className="mt-1.5 opacity-70">{t('jane:fit.estimated')}</p>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
})
