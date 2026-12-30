import { createContext, createElement, useContext, type ReactNode } from 'react'

/**
 * Whether the content being rendered belongs to a conversation that used the
 * Tor tools. Below a `true`, links never open in the system browser (they are
 * copied for Tor Browser instead) and remote images are not loaded: either
 * would make this computer contact an address a Tor page chose, over the
 * normal network, with the user's real IP. A context, like
 * `RemoteImagesContext`, because the anchors sit deep in markdown and widgets.
 */
export const TorSensitiveContext = createContext(false)

export const useTorSensitive = (): boolean => useContext(TorSensitiveContext)

export const withTorSensitive = (sensitive: boolean, node: ReactNode): ReactNode =>
  sensitive
    ? createElement(TorSensitiveContext.Provider, { value: true }, node)
    : node
