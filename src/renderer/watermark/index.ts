/**
 * Generic tiled-text watermark layer.
 *
 * Deliberately provider-agnostic: the module renders whatever text a
 * provider hands it and knows nothing about where the text came from
 * (relay session, enterprise config, future sources). That independence is
 * what makes it a general app capability rather than a relay feature.
 *
 * Rendering mirrors the classic full-coverage approach so the layer also
 * covers embedded media: a fixed, non-interactive overlay tiled with a
 * rotated-text SVG, plus a second invisible copy as a cheap anti-tamper
 * net (removing the visible layer still leaves an undetectable duplicate
 * that can be checked via isWatermarkMounted()).
 */

export interface WatermarkOptions {
  /** Tile opacity for the visible layer, 0–1. Default 0.15. */
  opacity?: number
  /** Text rotation in degrees. Default -30. */
  angle?: number
}

const VISIBLE_CLASS = 'halo-watermark-layer'

function tileDataUrl(text: string, angle: number): string {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="255" height="180">` +
    `<text x="127" y="96" font-size="13" font-family="system-ui,sans-serif" ` +
    `fill="#808080" text-anchor="middle" transform="rotate(${angle} 127 96)">` +
    `${text.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c] ?? c)}` +
    `</text></svg>`
  return `url(data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(svg)))}`
}

function buildLayer(text: string, angle: number, opacity: number, invisible: boolean): HTMLDivElement {
  const d = document.createElement('div')
  d.setAttribute('aria-hidden', 'true')
  if (!invisible) d.classList.add(VISIBLE_CLASS)
  d.style.cssText =
    `position:fixed;inset:0;z-index:2147483600;pointer-events:none;` +
    `opacity:${opacity};background-image:${tileDataUrl(text, angle)};` +
    `background-repeat:repeat;`
  return d
}

/**
 * Mount the watermark overlay. No-op when a layer is already mounted
 * (React StrictMode double-mount, provider re-poll). Returns a disposer
 * that removes the layers — callers in the app shell normally never
 * dispose; the watermark lives for the whole session.
 */
export function mountWatermark(text: string, opts: WatermarkOptions = {}): () => void {
  if (!text) return () => {}
  const angle = opts.angle ?? -30
  const opacity = opts.opacity ?? 0.15
  if (isWatermarkMounted()) return () => {}
  const visible = buildLayer(text, angle, opacity, false)
  const hidden = buildLayer(text, angle, 0, true)
  document.body.append(visible, hidden)
  return () => {
    visible.remove()
    hidden.remove()
  }
}

/** Whether the visible watermark layer is currently in the DOM. */
export function isWatermarkMounted(): boolean {
  return document.getElementsByClassName(VISIBLE_CLASS).length > 0
}
