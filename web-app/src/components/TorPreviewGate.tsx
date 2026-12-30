import { useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { useTorSensitive } from '@/lib/torPrivacy'

/**
 * Holds back a live HTML preview in a conversation that used Tor until the
 * user asks for it. The preview's CSP stops ordinary requests but not every
 * way a script can reach out (WebRTC, DNS hints), and a page the model wrote
 * from Tor content may be the Tor page's own idea.
 */
export function TorPreviewGate({ children }: { children: ReactNode }) {
  const { t } = useTranslation()
  const torSensitive = useTorSensitive()
  const [shown, setShown] = useState(false)
  if (!torSensitive || shown) return <>{children}</>
  return (
    <div
      role="note"
      className="flex flex-col items-center gap-3 p-6 text-center text-sm text-muted-foreground"
    >
      <p>{t('common:torPreviewBlocked')}</p>
      <Button size="sm" variant="outline" onClick={() => setShown(true)}>
        {t('common:torPreviewShow')}
      </Button>
    </div>
  )
}
