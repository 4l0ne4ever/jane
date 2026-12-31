import { forwardRef, type AnchorHTMLAttributes } from 'react'
import { externalHref, isOnionUrl, openExternalUrl } from '@/lib/externalLink'
import { useTorSensitive } from '@/lib/torPrivacy'
import { cn } from '@/lib/utils'

export type ExternalAnchorProps = Omit<
  AnchorHTMLAttributes<HTMLAnchorElement>,
  'href' | 'target' | 'rel'
> & { href?: string | null }

/**
 * A link to a URL the app does not control (search results, citations, model
 * cards, server-provided pages). A web or mail link opens outside the app; any
 * other href (`javascript:`, `file:`, app routes, ...) renders as inert text.
 */
export const ExternalAnchor = forwardRef<
  HTMLAnchorElement,
  ExternalAnchorProps
>(({ href, onClick, children, ...props }, ref) => {
  // Markdown renderers pass their own target="_blank" through; drop it (see
  // below).
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { target: _target, ...rest } = props as typeof props & {
    target?: string
  }
  const external = externalHref(href)
  const torSensitive = useTorSensitive()
  if (!external) {
    return (
      <a ref={ref} {...rest}>
        {children}
      </a>
    )
  }
  // Copied, never opened, so it carries no `href`: with one, a middle click,
  // the context menu's "Open link" or a drag goes around the click handler to
  // the normal browser, and a webview may look the host up in DNS before
  // anything is clicked.
  if (torSensitive || isOnionUrl(external)) {
    return (
      <a
        ref={ref}
        {...rest}
        role="link"
        tabIndex={0}
        title={rest.title ?? external}
        data-tor-link={external}
        className={cn('cursor-pointer underline', rest.className)}
        onClick={(e) => {
          onClick?.(e)
          if (e.defaultPrevented) return
          e.preventDefault()
          openExternalUrl(external, { torSensitive })
        }}
        onKeyDown={(e) => {
          rest.onKeyDown?.(e)
          if (e.key !== 'Enter' || e.defaultPrevented) return
          e.preventDefault()
          openExternalUrl(external, { torSensitive })
        }}
      >
        {children}
      </a>
    )
  }
  // No target="_blank": the click handler opens the URL itself, and WebKitGTK
  // still raises a new-window request for a _blank link whose click was
  // cancelled, which the navigation guard would hand to the browser a second
  // time.
  return (
    <a
      ref={ref}
      {...rest}
      href={external}
      rel="noopener noreferrer"
      onClick={(e) => {
        onClick?.(e)
        if (e.defaultPrevented) return
        e.preventDefault()
        openExternalUrl(external, { torSensitive })
      }}
    >
      {children}
    </a>
  )
})
ExternalAnchor.displayName = 'ExternalAnchor'
