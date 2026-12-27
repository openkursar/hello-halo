/**
 * useWsRecovery
 *
 * Triggers a recovery callback when the WebSocket connection transitions
 * from disconnected/connecting → connected (i.e., a reconnect just succeeded).
 *
 * Purpose: Remote/Capacitor clients may lose WebSocket events during brief
 * disconnections. Components that display real-time data (the chat page,
 * ImChatView) use this hook to reload their messages after a reconnect,
 * ensuring no events are silently lost.
 *
 * In Electron mode this is a no-op (events reach the renderer via IPC).
 */

import { useEffect, useRef } from 'react'
import { isElectron, onWsAuthenticated } from '../api/transport'

/**
 * Calls `onReconnect` whenever the WebSocket transitions to 'connected'
 * from a non-connected state (skips the initial connection on mount).
 */
export function useWsRecovery(onReconnect: () => void): void {
  // Stable ref to avoid re-subscribing when the callback identity changes
  const callbackRef = useRef(onReconnect)
  callbackRef.current = onReconnect

  useEffect(() => {
    if (isElectron()) return

    // Subscribing after login reports the existing connection immediately. Without
    // that baseline a newly opened chat would skip its first actual reconnect.
    let connected = false
    return onWsAuthenticated(() => {
      if (connected) callbackRef.current()
      connected = true
    })
  }, [])
}
