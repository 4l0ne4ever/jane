import { memo, useMemo, useState } from 'react'
import { Shuffle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { useEngineHost } from '@/hooks/useEngineHost'
import { HubEngineAction } from '@/containers/HubEngineAction'
import {
  BUILT_IN_ENGINES,
  ENGINE_LABELS,
  engineOptions,
  isSplitGguf,
  type WeightFormat,
} from '@/lib/modelEngines'
import { getProviderLogo } from '@/lib/utils'
import { janeRepoId } from '@/lib/engineActions'

/**
 * My models: give one of Jane's own models (llama.cpp / MLX) to Ollama, LM
 * Studio or Splash, sharing its file (no download, no copy).
 */
export const RunWithOtherEngine = memo(function RunWithOtherEngine({
  modelId,
  name,
  format,
}: {
  modelId: string
  name: string
  format: WeightFormat
}) {
  const { t } = useTranslation()
  const host = useEngineHost()
  const [open, setOpen] = useState(false)
  const repoId = janeRepoId(modelId)
  const spec = useMemo(
    () => ({ format, names: [modelId, name], split: isSplitGguf(modelId) }),
    [format, modelId, name]
  )
  const others = useMemo(
    () =>
      engineOptions(spec, host).filter(
        (o) => !BUILT_IN_ENGINES.includes(o.engine) && o.block !== 'format'
      ),
    [spec, host]
  )
  const ref = useMemo(
    () => ({
      repoId,
      format,
      // Jane keeps a GGUF as model.gguf; other apps list it by this name.
      fileName: format === 'gguf' ? `${repoId.split('/')[1]}.gguf` : undefined,
      name,
      names: [modelId, name],
    }),
    [repoId, format, name, modelId]
  )

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          className="shrink-0 text-muted-foreground"
          aria-label={t('jane:engines.otherEngines')}
          title={t('jane:engines.otherEngines')}
        >
          <Shuffle className="size-4" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-2">
        <p className="px-2 pb-2 text-xs font-medium text-foreground">{t('jane:engines.otherEngines')}</p>
        {others.length === 0 ? (
          <p className="px-2 pb-1 text-xs text-muted-foreground">{t('jane:engines.noOtherEngine')}</p>
        ) : (
          // Mounted only while open: each row looks the model up.
          open && (
            <ul className="flex flex-col">
              {others.map(({ engine, block }) => (
                <li key={engine} className="flex items-center gap-2 rounded-md px-2 py-1.5">
                  <img src={getProviderLogo(engine)} alt="" className="size-4 rounded-sm" />
                  <span className="flex-1 text-sm">{ENGINE_LABELS[engine]}</span>
                  <HubEngineAction
                    engine={engine}
                    block={block}
                    variantRef={ref}
                    janeId={modelId}
                    janeHas
                    builtInCell={null}
                  />
                </li>
              ))}
            </ul>
          )
        )}
      </PopoverContent>
    </Popover>
  )
})
