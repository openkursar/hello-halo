/**
 * RelayWatermark — app-side watermark for pages served through a relay
 * (src/shared/remote-device-directory/PROTOCOL.md provider).
 *
 * The relay provides identity, never markup or code: GET <directory>session
 * returns the watermark text for this browser session, and the app renders
 * a visible overlay only when the deployment explicitly opts in.
 * Renders nothing outside a relay shell (Electron / Capacitor / plain web
 * stay untouched).
 */
import { useEffect, useState } from 'react'
import { isRelayAppShell } from '../../api/transport'
import { getRelaySession } from '../../api/device-directory.api'

function tileLayer(text: string, opacity: number): React.CSSProperties {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="255" height="180">` +
    `<text x="127" y="96" font-size="13" font-family="system-ui,sans-serif" ` +
    `fill="#808080" text-anchor="middle" transform="rotate(-45 127 96)">` +
    `${text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')}</text></svg>`
  return {
    position: 'fixed',
    inset: 0,
    zIndex: 2147483600,
    pointerEvents: 'none',
    opacity,
    backgroundImage: `url("data:image/svg+xml,${encodeURIComponent(svg)}")`,
    backgroundRepeat: 'repeat',
  }
}

export function RelayWatermark() {
  const [text, setText] = useState<string | null>(null)

  useEffect(() => {
    if (!isRelayAppShell()) return
    let cancelled = false
    getRelaySession()
      .then((s) => {
        if (!cancelled && s?.watermark) setText(s.watermark)
      })
      .catch(() => {
        /* No session (offline relay, auth wall) — no watermark. */
      })
    return () => {
      cancelled = true
    }
  }, [])

  if (!text) return null
  return <div aria-hidden="true" style={tileLayer(text, 0.15)} />
}
