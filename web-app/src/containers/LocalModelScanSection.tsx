import { useEffect, useMemo, useRef, useState } from 'react'
import { FolderSearch, HardDriveDownload, Loader, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { useModelProvider } from '@/hooks/useModelProvider'
import { useHardware } from '@/hooks/useHardware'
import { getServiceHub } from '@/hooks/useServiceHub'
import { isAppleSilicon } from '@/lib/modelCompatibility'
import { cn, formatBytes } from '@/lib/utils'
import {
  addFoundModel,
  suggestModelId,
  useLocalModelScan,
  type FoundModel,
} from '@/lib/localModelScan'

/** Scans once per session when the page first shows; the button rescans. */
let autoScanned = false

/**
 * Models already on this machine (other apps, the Hugging Face cache, the
 * user's folders) that Jane can use without downloading them again.
 */
export function LocalModelScanSection({ onAdded }: { onAdded?: () => void }) {
  const { t } = useTranslation()
  const { scanning, result, error, scan } = useLocalModelScan()
  const providers = useModelProvider((s) => s.providers)
  const setProviders = useModelProvider((s) => s.setProviders)
  const appleSilicon = isAppleSilicon(useHardware((s) => s.hardwareData))
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [adding, setAdding] = useState<{ done: number; total: number } | null>(null)

  useEffect(() => {
    if (autoScanned) return
    autoScanned = true
    void scan()
  }, [scan])

  const usable = (m: FoundModel) => m.format === 'gguf' || appleSilicon
  const fresh = useMemo(
    () => (result?.models ?? []).filter((m) => !m.already_imported),
    [result]
  )
  const alreadyCount = (result?.models.length ?? 0) - fresh.length

  // Preselect usable models the first time a scan shows them; a rescan keeps
  // what the user unticked.
  const shownRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    setSelected((prev) => {
      const next = new Set<string>()
      for (const m of fresh) {
        if (!usable(m)) continue
        if (shownRef.current.has(m.path) ? prev.has(m.path) : true) next.add(m.path)
        shownRef.current.add(m.path)
      }
      return next
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fresh, appleSilicon])

  const toggle = (path: string) =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })

  const pickFolder = async () => {
    const dir = await getServiceHub().dialog().open({ multiple: false, directory: true })
    if (typeof dir === 'string' && dir) await scan(dir)
  }

  const addSelected = async () => {
    const chosen = fresh.filter((m) => selected.has(m.path) && usable(m))
    if (chosen.length === 0) return
    const taken = new Set(
      providers
        .filter((p) => p.provider === 'llamacpp' || p.provider === 'mlx')
        .flatMap((p) => p.models.map((m) => m.id.toLowerCase()))
    )
    const failed: string[] = []
    setAdding({ done: 0, total: chosen.length })
    for (const [i, m] of chosen.entries()) {
      try {
        await addFoundModel(m, suggestModelId(m.name, taken))
      } catch (e) {
        failed.push(`${m.name}: ${e instanceof Error ? e.message : String(e)}`)
      }
      setAdding({ done: i + 1, total: chosen.length })
    }
    setAdding(null)
    try {
      setProviders(await getServiceHub().providers().getProviders())
    } catch {
      // The list refreshes on the next app start anyway.
    }
    const added = chosen.length - failed.length
    if (added > 0) toast.success(t('jane:scan.added', { count: added }))
    if (failed.length > 0) {
      toast.error(t('jane:scan.addFailed', { count: failed.length }), {
        description: (
          <ul className="flex flex-col gap-1 break-all">
            {failed.slice(0, 3).map((f) => (
              <li key={f}>{f}</li>
            ))}
          </ul>
        ),
      })
    }
    onAdded?.()
    await scan()
  }

  const selectedCount = fresh.filter((m) => selected.has(m.path) && usable(m)).length
  const usableCount = fresh.filter(usable).length
  const allSelected = usableCount > 0 && selectedCount === usableCount
  const toggleAll = () =>
    setSelected(allSelected ? new Set() : new Set(fresh.filter(usable).map((m) => m.path)))

  return (
    <section
      className="rounded-lg border border-border/60 p-4 flex flex-col gap-3"
      data-testid="local-model-scan"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="font-medium text-foreground">{t('jane:scan.title')}</h3>
          <p className="text-xs text-muted-foreground">
            {t('jane:scan.desc')}
            {IS_MACOS && ` ${t('jane:scan.protectedHint')}`}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button size="sm" variant="outline" disabled={scanning || adding !== null} onClick={() => void pickFolder()}>
            <FolderSearch className="size-3.5" />
            {t('jane:scan.pickFolder')}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={scanning || adding !== null}
            onClick={() => void scan()}
            aria-label={t('jane:scan.rescan')}
          >
            <RefreshCw className={cn('size-3.5', scanning && 'animate-spin')} />
            {t('jane:scan.rescan')}
          </Button>
        </div>
      </div>

      {scanning && !result && (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Loader className="size-3.5 animate-spin" />
          {t('jane:scan.scanning')}
        </p>
      )}
      {error && <p className="text-xs text-destructive break-words">{error}</p>}

      {result && fresh.length === 0 && (
        <p className="text-xs text-muted-foreground">
          {alreadyCount > 0
            ? t('jane:scan.allAdded', { count: alreadyCount })
            : t('jane:scan.none')}
        </p>
      )}

      {fresh.length > 0 && (
        <>
          <label className="-mx-2 flex cursor-pointer items-center gap-2.5 px-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              className="size-4 shrink-0 accent-primary"
              checked={allSelected}
              ref={(el) => {
                if (el) el.indeterminate = selectedCount > 0 && !allSelected
              }}
              disabled={usableCount === 0 || adding !== null}
              onChange={toggleAll}
            />
            {t('jane:scan.selectAll', { count: usableCount })}
          </label>
          <ul className="-mx-2 flex flex-col">
            {fresh.map((m) => {
              const ok = usable(m)
              return (
                <li key={m.path}>
                  <label
                    className={cn(
                      'flex items-start gap-2.5 rounded-md px-2 py-2 text-sm',
                      ok ? 'cursor-pointer hover:bg-muted/30' : 'opacity-60'
                    )}
                    title={m.path}
                  >
                    <input
                      type="checkbox"
                      className="mt-0.5 size-4 shrink-0 accent-primary"
                      checked={ok && selected.has(m.path)}
                      disabled={!ok || adding !== null}
                      onChange={() => toggle(m.path)}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-foreground">{m.name}</span>
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                        <span>{t(`jane:scan.source.${m.source}`)}</span>
                        <span className="font-mono uppercase">{m.format}</span>
                        {m.mmproj_path && <span>{t('jane:scan.vision')}</span>}
                        {!ok && <span>{t('jane:scan.mlxNeedsAppleSilicon')}</span>}
                        <span className="truncate font-mono opacity-70">{m.path}</span>
                      </span>
                    </span>
                    <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                      {formatBytes(m.size_bytes)}
                    </span>
                  </label>
                </li>
              )
            })}
          </ul>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-3">
            <p className="text-xs text-muted-foreground">
              {t('jane:scan.inPlace')}
              {alreadyCount > 0 && ` ${t('jane:scan.alreadyHave', { count: alreadyCount })}`}
            </p>
            <Button size="sm" disabled={selectedCount === 0 || adding !== null} onClick={() => void addSelected()}>
              {adding ? (
                <Loader className="size-3.5 animate-spin" />
              ) : (
                <HardDriveDownload className="size-3.5" />
              )}
              {adding
                ? t('jane:scan.adding', { done: adding.done, total: adding.total })
                : t('jane:scan.add', { count: selectedCount })}
            </Button>
          </div>
        </>
      )}
      {result?.truncated && <p className="text-xs text-muted-foreground">{t('jane:scan.truncated')}</p>}
    </section>
  )
}
