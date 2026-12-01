/**
 * Where an image written in an AI reply is loaded from.
 *
 * A reply may show a web image or a file on this computer. Sanitizing keeps
 * only http(s) image sources, which would drop a Windows drive path or a
 * `file://` URL before the reply is shown, so a local source is set aside
 * before sanitizing and put back after it. The desktop then loads it through
 * `halo-file://`; where this computer's files cannot be read (remote web,
 * mobile) the image is shown as its alt text, never as a broken image.
 */

import { toHaloFileUrl } from '../../shared/halo-file-url'

interface HastNode {
  type: string
  tagName?: string
  properties?: Record<string, unknown>
  data?: Record<string, unknown>
  children?: HastNode[]
}

/** Same bounds as a file link in a reply. */
const MAX_PATH_CHARS = 400
const MAX_SOURCE_CHARS = MAX_PATH_CHARS * 3
const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i
const LOCAL_IMAGE_DATA = 'haloLocalImage'

/**
 * Absolute path of an image file on this computer named by an image source: a
 * POSIX path, a Windows drive path or a local `file://` URL, ending in an
 * image extension. Relative paths, `~`, URLs of other schemes, network shares
 * and anything carrying a query, fragment or a `%` in the name are not.
 */
export function localImagePath(src: string): string | null {
  // The file is read up to a `?` or `#`, so `/dev/zero#.png` would read `/dev/zero`.
  if (!src || src.length > MAX_SOURCE_CHARS || /[?#]/.test(src)) return null
  let path = src
  if (/^file:/i.test(src)) {
    let url: URL
    try {
      url = new URL(src)
    } catch {
      return null
    }
    if (url.host && url.host !== 'localhost') return null
    path = /^\/[A-Za-z]:\//.test(url.pathname) ? url.pathname.slice(1) : url.pathname
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(path)
  } catch {
    return null
  }
  // The file is opened from its path pasted into a URL unencoded, so a `%` left
  // in the name is decoded again: `chart%20one.png` would open `chart one.png`.
  if (!decoded || decoded.length > MAX_PATH_CHARS || /[\u0000-\u001f\u007f?#%]/.test(decoded)) return null
  // `\\host\share` or `//host/share` would make Windows connect to that host.
  if (/^[\\/]{2}/.test(decoded) || !IMAGE_FILE.test(decoded)) return null
  return decoded.startsWith('/') || /^[A-Za-z]:[\\/]/.test(decoded) ? decoded : null
}

export interface ReplyImageSource {
  /** What the image element loads. */
  url: string
  /** The file on this computer, for a local image. */
  path?: string
}

/**
 * How a reply image is loaded, or null when it is shown as its alt text: a
 * local file where files cannot be read, a relative path, or any source that
 * is neither a local file nor a web image.
 */
export function replyImageSource(src: string, readsLocalFiles: boolean): ReplyImageSource | null {
  const path = localImagePath(src)
  if (path) return readsLocalFiles ? { url: toHaloFileUrl(path), path } : null
  return /^https?:\/\//i.test(src) ? { url: src } : null
}

function visit(node: HastNode, apply: (node: HastNode) => void): void {
  apply(node)
  for (const child of node.children ?? []) visit(child, apply)
}

/** Rehype plugin, before sanitizing: remembers each local image source. */
export function rehypeKeepLocalImages() {
  return (tree: HastNode) => visit(tree, node => {
    const src = node.properties?.src
    if (node.tagName === 'img' && typeof src === 'string' && localImagePath(src)) {
      node.data = { ...node.data, [LOCAL_IMAGE_DATA]: src }
    }
  })
}

/** Rehype plugin, after sanitizing: puts back the local image sources it removed. */
export function rehypeRestoreLocalImages() {
  return (tree: HastNode) => visit(tree, node => {
    const src = node.data?.[LOCAL_IMAGE_DATA]
    if (node.tagName === 'img' && typeof src === 'string' && localImagePath(src)) {
      node.properties = { ...node.properties, src }
      delete node.data?.[LOCAL_IMAGE_DATA]
    }
  })
}
