/**
 * An image written in an AI reply: clicking it opens the same full-screen
 * viewer as images people send and images in the AI's work steps. On hover,
 * a web image can be saved and a file on this computer shown in its folder.
 */

import { useState, type MouseEvent } from 'react'
import { Download, FolderOpen } from 'lucide-react'
import { api } from '../../api'
import { isElectron } from '../../api/transport'
import { useTranslation } from '../../i18n'
import { localImagePath, replyImageSource } from '../../lib/markdown-images'
import type { ImageAttachment } from '../../types'
import { ImageViewer } from './ImageViewer'

/** Below this shown size on either side the action button would cover the image (a badge, an icon). */
const MIN_ACTION_SIDE = 64

interface MarkdownImageProps {
  src?: unknown
  alt?: unknown
  width?: unknown
  height?: unknown
  title?: unknown
}

/** A size the reply gave, kept as written. */
function size(value: unknown): string | number | undefined {
  return typeof value === 'string' || typeof value === 'number' ? value : undefined
}

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
}

function fileNameOf(url: string, type: string): string {
  let name = new URL(url).pathname.split('/').pop() ?? ''
  try {
    name = decodeURIComponent(name)
  } catch {
    // Kept as written.
  }
  return /\.\w{1,5}$/.test(name) ? name : `${name || 'image'}.${EXTENSIONS[type] ?? 'png'}`
}

/** Saves a web image; one the page may not read is opened in the browser instead. */
async function saveWebImage(url: string): Promise<void> {
  try {
    const response = await fetch(url)
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const blob = await response.blob()
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = fileNameOf(url, blob.type)
    link.click()
    URL.revokeObjectURL(link.href)
  } catch (error) {
    console.warn('[MarkdownImage] Could not save a reply image; opening it in the browser', { error: String(error) })
    window.open(url, '_blank')
  }
}

export function MarkdownImage({ src, alt, width, height, title }: MarkdownImageProps) {
  const { t } = useTranslation()
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  const [viewing, setViewing] = useState(false)
  const [roomy, setRoomy] = useState(false)

  const label = typeof alt === 'string' ? alt : ''
  const desktop = isElectron()
  const local = !desktop && typeof src === 'string' ? localImagePath(src) : null
  const generated = local && /[/\\]generated-images[/\\][a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.(?:png|jpg|webp)$/i.test(local)
  const source = generated ? { url: api.getArtifactDownloadUrl(local), path: local }
    : typeof src === 'string' ? replyImageSource(src, desktop) : null
  if (!source || failedUrl === source.url) return label ? <>{label}</> : null

  const open = (event: MouseEvent<HTMLImageElement>) => {
    // An image inside a link follows the link.
    if (event.currentTarget.parentElement?.closest('a, [data-file-mention]')) return
    setViewing(true)
  }
  const save = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault()
    event.stopPropagation()
    if (generated) void api.downloadArtifact(local)
    else if (source.path) void api.showArtifactInFolder(source.path)
    else void saveWebImage(source.url)
  }
  const action = desktop && source.path ? t('Show in folder') : t('Download image')
  const attachment: ImageAttachment = {
    id: source.url,
    type: 'image',
    // Not read: the viewer loads `url`.
    mediaType: 'image/png',
    data: '',
    url: source.url,
    name: label || undefined,
  }

  return (
    <span className="group/image relative my-4 inline-block max-w-full">
      <img
        src={source.url}
        alt={label}
        width={size(width)}
        height={size(height)}
        title={typeof title === 'string' ? title : undefined}
        onClick={open}
        onLoad={event => {
          const shown = event.currentTarget
          setRoomy(shown.offsetWidth >= MIN_ACTION_SIDE && shown.offsetHeight >= MIN_ACTION_SIDE)
        }}
        onError={() => {
          console.warn('[MarkdownImage] A reply image could not be loaded; showing its text', { local: !!source.path })
          setFailedUrl(source.url)
        }}
        className="block max-w-full cursor-pointer rounded-lg transition-opacity hover:opacity-95"
      />
      {roomy && (
        <button
          type="button"
          onClick={save}
          title={action}
          aria-label={action}
          className="absolute bottom-2 right-2 flex h-8 w-8 items-center justify-center rounded-md border border-border bg-background/90 text-muted-foreground opacity-0 shadow-sm transition-opacity hover:text-foreground focus-visible:opacity-100 group-hover/image:opacity-100 [@media(hover:none)]:opacity-100"
        >
          {desktop && source.path ? <FolderOpen size={14} /> : <Download size={14} />}
        </button>
      )}
      {viewing && <ImageViewer images={[attachment]} onClose={() => setViewing(false)} />}
    </span>
  )
}
