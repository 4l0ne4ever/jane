import { useCallback, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { toast } from 'sonner'
import { route } from '@/constants/routes'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { OllamaNeedsCopyError, lmStudioModelKey } from '@/lib/engineLinks'
import {
  addToEngine,
  downloadWithEngine,
  ensureRunning,
  type HubVariantRef,
} from '@/lib/engineActions'
import { ENGINE_LABELS, type EngineId } from '@/lib/modelEngines'
import type { LinkSource } from '@/lib/variantEnginePlan'
import { formatBytes } from '@/lib/utils'

/**
 * The actions on one model for one engine, with their feedback: open it in a
 * chat, add it by link (asking before Ollama would need a copy), or download
 * it with the engine. Shared by the Hub and My models.
 */
export function useEngineRunner(
  engine: EngineId,
  ref: HubVariantRef,
  opts: { janeId: string; onChanged?: () => void }
) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [busy, setBusy] = useState(false)
  const label = ENGINE_LABELS[engine]
  const name = ref.name
  const { janeId, onChanged } = opts

  const fail = useCallback(
    (error: unknown) =>
      toast.error(t('jane:engines.failed', { model: name, engine: label }), {
        description: error instanceof Error ? error.message : String(error),
      }),
    [t, name, label]
  )

  const openModel = useCallback(
    async (modelId: string | null, path?: string) => {
      setBusy(true)
      try {
        if (engine === 'ollama' || engine === 'lmstudio') await ensureRunning(engine)
        const id = modelId ?? (path ? await lmStudioModelKey(path) : null)
        if (!id) throw new Error(`${label} does not list ${name} yet`)
        await navigate({
          to: route.home,
          params: {},
          search: { threadModel: { id, provider: engine } },
        })
      } catch (error) {
        fail(error)
      } finally {
        setBusy(false)
      }
    },
    [engine, label, name, navigate, fail]
  )

  const add = useCallback(
    async function add(source: LinkSource, allowCopy = false): Promise<void> {
      setBusy(true)
      try {
        if (engine === 'splash') toast.info(t('jane:engines.splashStarting', { model: name }))
        const result = await addToEngine(engine, source, ref, {
          janeId,
          allowCopy,
          onDraftDownload: (bytes) =>
            toast.info(t('jane:engines.splashDraft', { size: formatBytes(bytes) }), {
              duration: 10_000,
            }),
        })
        onChanged?.()
        toast.success(
          result.copied
            ? t('jane:engines.copied', { model: name, engine: label, size: formatBytes(source.sizeBytes) })
            : result.symbolic
              ? t('jane:engines.addedSymbolic', { model: name, engine: label })
              : t('jane:engines.added', { model: name, engine: label })
        )
      } catch (error) {
        if (error instanceof OllamaNeedsCopyError) {
          // Never a silent copy: the user sees the size and chooses.
          toast.warning(
            t('jane:engines.needsCopy', { model: name, size: formatBytes(error.bytes || source.sizeBytes) }),
            {
              duration: 15_000,
              action: { label: t('jane:engines.copyAnyway'), onClick: () => void add(source, true) },
            }
          )
        } else {
          fail(error)
        }
      } finally {
        setBusy(false)
      }
    },
    [engine, ref, janeId, onChanged, t, name, label, fail]
  )

  const download = useCallback(async () => {
    if (engine !== 'ollama' && engine !== 'lmstudio' && engine !== 'splash') return
    setBusy(true)
    try {
      if (engine === 'splash') toast.info(t('jane:engines.splashStarting', { model: name }))
      else toast.success(t('jane:engines.downloadStarted', { model: name, engine: label }))
      await downloadWithEngine(engine, ref)
      onChanged?.()
    } catch (error) {
      fail(error)
    } finally {
      setBusy(false)
    }
  }, [engine, ref, onChanged, t, name, label, fail])

  return { busy, openModel, add, download }
}
