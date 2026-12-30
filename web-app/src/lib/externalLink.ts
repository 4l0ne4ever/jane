import { openUrl } from '@tauri-apps/plugin-opener'
import { toast } from 'sonner'
import { isPlatformTauri } from '@/lib/platform/utils'
import i18n from '@/i18n/setup'

/** Schemes a link may open, always outside the app. */
const EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])

/** True when `href` targets a Tor `.onion` hidden service host. */
export function isOnionUrl(href: string | undefined | null): boolean {
  if (!href) return false
  try {
    const url = new URL(href)
    const host = url.hostname.replace(/\.+$/, '').toLowerCase()
    return host === 'onion' || host.endsWith('.onion')
  } catch {
    return false
  }
}

/**
 * The absolute URL `href` names when it should open in the system browser (or
 * mail client), else `null`. Relative paths, fragments and every other scheme
 * (`javascript:`, `file:`, `asset:`, app routes, ...) return `null`.
 */
export function externalHref(href: string | undefined | null): string | null {
  if (!href) return null
  try {
    const url = new URL(href)
    return EXTERNAL_PROTOCOLS.has(url.protocol) ? url.href : null
  } catch {
    return null
  }
}

/**
 * Open a URL outside the app. On desktop this goes through the opener plugin:
 * the app window itself must never navigate away from the app.
 *
 * `.onion` URLs are NEVER handed to the clearnet OS browser (which would leak
 * the hidden-service domain to the system DNS resolver); instead they are
 * copied to the clipboard with a toast instructing the user to open them in
 * Tor Browser.
 *
 * With `torSensitive` (the link sits in a conversation that used the Tor
 * tools) a clearweb web link is copied the same way instead of opened: a Tor
 * page can put any address in front of the model, and opening it in the
 * normal browser would show that site the user's real IP.
 */
export function openExternalUrl(
  url: string,
  options: { torSensitive?: boolean } = {}
): void {
  const safe = externalHref(url)
  if (!safe) {
    console.warn('Blocked opening non-external URL:', url)
    return
  }
  if (options.torSensitive && !safe.startsWith('mailto:')) {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(safe).catch(() => {})
    }
    toast.info(i18n.t('common:torLinkCopied'))
    return
  }
  if (isOnionUrl(safe)) {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(safe).catch(() => {})
    }
    toast.info('Copied .onion URL to clipboard — open it in Tor Browser (clearnet browser blocked for OPSEC).')
    return
  }
  if (isPlatformTauri()) {
    void openUrl(safe).catch((error) =>
      console.error('Failed to open external URL:', error)
    )
    return
  }
  window.open(safe, '_blank', 'noopener,noreferrer')
}
