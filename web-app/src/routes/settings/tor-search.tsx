import { createFileRoute } from '@tanstack/react-router'
import { route } from '@/constants/routes'
import HeaderPage from '@/containers/HeaderPage'
import SettingsMenu from '@/containers/SettingsMenu'
import { Card, CardItem } from '@/containers/Card'
import { LocalToolsPanel } from '@/containers/LocalToolsPanel'
import { Switch } from '@/components/ui/switch'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { Input } from '@/components/ui/input'
import {
  ChevronsUpDown,
  Loader,
  RefreshCw,
  ShieldCheck,
  ShieldAlert,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import { useCallback, useEffect, useState } from 'react'
import { cn } from '@/lib/utils'
import {
  torBlocklistCheckEntry,
  torBlocklistStatus,
  torBlocklistUpdate,
  torCheckConnection,
  type TorBlocklistStatus,
  type TorConnectionStatus,
} from '@janhq/tauri-plugin-torsearch-api'
import {
  TOR_SEARCH_PROVIDERS,
  useTorSearchConfig,
  type TorSearchProviderId,
} from '@/hooks/useTorSearchConfig'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const Route = createFileRoute(route.settings.tor_search as any)({
  component: TorSearchContent,
})

const TorIcon = () => (
  <img
    src="/images/model-provider/tor.svg"
    alt=""
    className="size-4 shrink-0 rounded-full border border-border/50 bg-background object-contain"
  />
)

function TorSearchContent() {
  const { t } = useTranslation()
  const {
    enabled,
    provider,
    socksProxy,
    endpoint,
    allowClearweb,
    taintGuard,
    blocklistEnabled,
    blocklistCustom,
    setEnabled,
    setProvider,
    setSocksProxy,
    setEndpoint,
    setAllowClearweb,
    setTaintGuard,
    setBlocklistEnabled,
    addBlocklistEntry,
    removeBlocklistEntry,
  } = useTorSearchConfig()

  const providerMeta =
    TOR_SEARCH_PROVIDERS.find((p) => p.id === provider) ??
    TOR_SEARCH_PROVIDERS[0]

  const [checking, setChecking] = useState(false)
  const [connStatus, setConnStatus] = useState<TorConnectionStatus | null>(null)

  const checkTor = useCallback(async () => {
    setChecking(true)
    try {
      const res = await torCheckConnection(socksProxy.trim() || undefined)
      setConnStatus(res)
    } catch (err) {
      setConnStatus({
        connected: false,
        proxy_url: socksProxy.trim(),
        source: 'none',
        latency_ms: 0,
        message: err instanceof Error ? err.message : String(err),
      })
    } finally {
      setChecking(false)
    }
  }, [socksProxy])

  useEffect(() => {
    void checkTor()
  }, [checkTor])

  return (
    <TorSearchLayout
      t={t}
      enabled={enabled}
      setEnabled={setEnabled}
      connection={{ connStatus, checking, checkTor }}
      providerMeta={providerMeta}
      provider={provider}
      setProvider={setProvider}
      endpoint={endpoint}
      setEndpoint={setEndpoint}
      socksProxy={socksProxy}
      setSocksProxy={setSocksProxy}
      allowClearweb={allowClearweb}
      setAllowClearweb={setAllowClearweb}
      taintGuard={taintGuard}
      setTaintGuard={setTaintGuard}
      blocklist={
        <BlocklistSettings
          enabled={blocklistEnabled !== false}
          custom={Array.isArray(blocklistCustom) ? blocklistCustom : []}
          socksProxy={socksProxy}
          setEnabled={setBlocklistEnabled}
          add={addBlocklistEntry}
          remove={removeBlocklistEntry}
        />
      }
    />
  )
}

/** Ahmia's abuse list: the switch, the list's status, and the user's own entries. */
export function BlocklistSettings({
  enabled,
  custom,
  socksProxy,
  setEnabled,
  add,
  remove,
}: {
  enabled: boolean
  custom: string[]
  socksProxy: string
  setEnabled: (v: boolean) => void
  add: (entry: string) => void
  remove: (entry: string) => void
}) {
  const { t } = useTranslation()
  const [status, setStatus] = useState<TorBlocklistStatus | null>(null)
  const [updating, setUpdating] = useState(false)
  const [draft, setDraft] = useState('')
  const [draftError, setDraftError] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    torBlocklistStatus()
      .then((s) => live && setStatus(s))
      .catch(() => live && setStatus(null))
    return () => {
      live = false
    }
  }, [])

  const update = async () => {
    setUpdating(true)
    try {
      const s = await torBlocklistUpdate(socksProxy.trim() || undefined)
      setStatus(s)
      toast.success(t('settings:torSearch.blocklistUpdated', { count: s.entries }))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String((err as { message?: string })?.message ?? err))
    } finally {
      setUpdating(false)
    }
  }

  const submit = async () => {
    const entry = draft.trim()
    if (!entry) return
    try {
      await torBlocklistCheckEntry(entry)
    } catch (err) {
      setDraftError(
        (err as { message?: string })?.message ?? String(err)
      )
      return
    }
    if (custom.includes(entry)) {
      setDraftError(t('settings:torSearch.blocklistDuplicate'))
      return
    }
    add(entry)
    setDraft('')
    setDraftError(null)
  }

  const statusLine = status?.error
    ? status.error
    : status?.present
      ? [
          t('settings:torSearch.blocklistStatus', {
            count: status.entries,
            date: status.updated_at
              ? new Date(status.updated_at * 1000).toLocaleDateString()
              : '?',
          }),
          status.stale ? t('settings:torSearch.blocklistStale') : '',
        ]
          .filter(Boolean)
          .join(' ')
      : t('settings:torSearch.blocklistMissing')

  return (
    <>
      <CardItem
        title={t('settings:torSearch.blocklist')}
        description={
          <div className="space-y-1">
            <p>{t('settings:torSearch.blocklistDesc')}</p>
            {enabled && (
              <p className="text-xs" data-testid="tor-blocklist-status">
                {statusLine}
              </p>
            )}
          </div>
        }
        actions={
          <div className="flex items-center gap-2">
            {enabled && (
              <Button
                variant="outline"
                size="sm"
                disabled={updating}
                onClick={() => void update()}
                className="gap-1.5"
              >
                {updating ? (
                  <Loader className="size-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="size-3.5" />
                )}
                {t('settings:torSearch.blocklistUpdate')}
              </Button>
            )}
            <Switch
              aria-label={t('settings:torSearch.blocklist')}
              checked={enabled}
              onCheckedChange={setEnabled}
            />
          </div>
        }
      />
      {enabled && (
        <CardItem
          title={t('settings:torSearch.blocklistCustom')}
          className="block"
          description={
            <div className="space-y-2">
              <p>{t('settings:torSearch.blocklistCustomDesc')}</p>
              <form
                className="flex gap-2"
                onSubmit={(e) => {
                  e.preventDefault()
                  void submit()
                }}
              >
                <Input
                  type="text"
                  className="w-full font-mono text-xs"
                  placeholder={t('settings:torSearch.blocklistCustomPlaceholder')}
                  value={draft}
                  aria-invalid={!!draftError}
                  onChange={(e) => {
                    setDraft(e.target.value)
                    setDraftError(null)
                  }}
                />
                <Button type="submit" variant="outline" size="sm" disabled={!draft.trim()}>
                  {t('settings:torSearch.blocklistAdd')}
                </Button>
              </form>
              {draftError && (
                <p className="text-xs text-destructive">{draftError}</p>
              )}
              {custom.length > 0 && (
                <ul className="space-y-1">
                  {custom.map((entry) => (
                    <li
                      key={entry}
                      className="flex items-center justify-between gap-2 rounded border border-border/50 px-2 py-1"
                    >
                      <span className="truncate font-mono text-xs">{entry}</span>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-6 shrink-0"
                        aria-label={`${t('settings:torSearch.blocklistRemove')} ${entry}`}
                        onClick={() => remove(entry)}
                      >
                        <X className="size-3.5" />
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          }
        />
      )}
    </>
  )
}

type TFn = ReturnType<typeof useTranslation>['t']

function TorSearchLayout({
  t,
  enabled,
  setEnabled,
  connection: { connStatus, checking, checkTor },
  providerMeta,
  provider,
  setProvider,
  endpoint,
  setEndpoint,
  socksProxy,
  setSocksProxy,
  allowClearweb,
  setAllowClearweb,
  taintGuard,
  setTaintGuard,
  blocklist,
}: {
  t: TFn
  enabled: boolean
  setEnabled: (v: boolean) => void
  connection: {
    connStatus: TorConnectionStatus | null
    checking: boolean
    checkTor: () => Promise<void>
  }
  providerMeta: (typeof TOR_SEARCH_PROVIDERS)[number]
  provider: TorSearchProviderId
  setProvider: (p: TorSearchProviderId) => void
  endpoint: string
  setEndpoint: (v: string) => void
  socksProxy: string
  setSocksProxy: (v: string) => void
  allowClearweb: boolean
  setAllowClearweb: (v: boolean) => void
  taintGuard: boolean
  setTaintGuard: (v: boolean) => void
  blocklist: React.ReactNode
}) {

  return (
    <div className="flex flex-col h-svh w-full">
      <HeaderPage>
        <div className="flex items-center gap-2 w-full">
          <span className="font-medium text-base font-studio">
            {t('common:settings')}
          </span>
        </div>
      </HeaderPage>
      <div className="flex h-[calc(100%-60px)]">
        <SettingsMenu />
        <div className="p-4 pt-0 w-full overflow-y-auto">
          <div className="flex flex-col justify-between gap-4 gap-y-3 w-full">
            <Card
              header={
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 mb-2">
                    <TorIcon />
                    <h1 className="text-foreground font-studio font-medium text-base">
                      {t('settings:torSearch.title')}
                    </h1>
                  </div>
                  <Switch checked={enabled} onCheckedChange={setEnabled} />
                </div>
              }
            >
              <CardItem
                title={t('settings:torSearch.enable')}
                description={t('settings:torSearch.enableDesc')}
              />

              <CardItem
                title={t('settings:torSearch.connection')}
                description={
                  <div className="space-y-2 mt-1">
                    <div className="flex items-center gap-2 text-xs">
                      {connStatus?.connected ? (
                        <>
                          <ShieldCheck className="size-4 text-green-600 dark:text-green-400 shrink-0" />
                          <span className="text-green-700 dark:text-green-400">
                            {t('settings:torSearch.connectedVia', {
                              proxy: connStatus.proxy_url,
                              latency: connStatus.latency_ms,
                            })}
                          </span>
                        </>
                      ) : (
                        <>
                          <ShieldAlert className="size-4 text-amber-600 dark:text-amber-400 shrink-0" />
                          <span className="text-muted-foreground">
                            {connStatus?.message ||
                              t('settings:torSearch.disconnected')}
                          </span>
                        </>
                      )}
                    </div>
                    <LocalToolsPanel only="tor" />
                  </div>
                }
                actions={
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={checking}
                    onClick={() => void checkTor()}
                    className="gap-1.5"
                  >
                    {checking ? (
                      <Loader className="size-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="size-3.5" />
                    )}
                    {t('settings:torSearch.testConnection')}
                  </Button>
                }
              />

              <CardItem
                title={t('settings:torSearch.provider')}
                description={providerMeta.description}
                actions={
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant="outline"
                        size="sm"
                        className="justify-between gap-2"
                      >
                        <TorIcon />
                        <span className="truncate">{providerMeta.label}</span>
                        <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground ml-2" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-56">
                      {TOR_SEARCH_PROVIDERS.map((p) => (
                        <DropdownMenuItem
                          key={p.id}
                          className={cn(
                            'cursor-pointer my-0.5 gap-2',
                            provider === p.id && 'bg-secondary-foreground/8'
                          )}
                          onClick={() => setProvider(p.id)}
                        >
                          <TorIcon />
                          <span className="truncate">{p.label}</span>
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                }
              />

              {providerMeta.requiresEndpoint && (
                <CardItem
                  title={t('settings:torSearch.endpoint')}
                  className="block"
                  description={
                    <div className="space-y-2">
                      <p>{t('settings:torSearch.endpointDesc')}</p>
                      <Input
                        type="text"
                        className="w-full"
                        placeholder={providerMeta.endpointPlaceholder ?? ''}
                        value={endpoint}
                        onChange={(e) => setEndpoint(e.target.value)}
                      />
                    </div>
                  }
                />
              )}

              <CardItem
                title={t('settings:torSearch.socksProxy')}
                className="block"
                description={
                  <div className="space-y-2">
                    <p>{t('settings:torSearch.socksProxyDesc')}</p>
                    <Input
                      type="text"
                      className="w-full font-mono text-xs"
                      placeholder={t('settings:torSearch.socksProxyPlaceholder')}
                      value={socksProxy}
                      onChange={(e) => setSocksProxy(e.target.value)}
                    />
                  </div>
                }
              />

              <CardItem
                title={t('settings:torSearch.allowClearweb')}
                description={t('settings:torSearch.allowClearwebDesc')}
                actions={
                  <Switch
                    checked={allowClearweb}
                    onCheckedChange={setAllowClearweb}
                  />
                }
              />

              {blocklist}

              <CardItem
                title={t('settings:torSearch.taintGuard')}
                description={t('settings:torSearch.taintGuardDesc')}
                actions={
                  <Switch
                    checked={taintGuard}
                    onCheckedChange={setTaintGuard}
                  />
                }
              />
            </Card>
            <Card
              header={
                <h2 className="text-foreground font-studio font-medium text-base mb-2">
                  {t('settings:torSearch.privacyTitle')}
                </h2>
              }
            >
              <CardItem description={t('settings:torSearch.privacyDesc')} />
            </Card>
          </div>
        </div>
      </div>
    </div>
  )
}
