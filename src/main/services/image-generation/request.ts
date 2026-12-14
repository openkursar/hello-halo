import { getImageSource, resolveImageSource, type ImageSource } from '../ai-sources'
import { ImageFileError, outputDirectory, readReferences, saveImage } from './files'
import { generateImage, ImageProviderError } from './providers'
import type { ImageToolScope } from './index'

const failure = {
  references: 'Could not read the original. Use a workspace image or attach it again.',
  directory: 'Cannot create the generated-images directory in this workspace.',
  account: 'Image source unavailable or changed. Check the image service in Settings.',
  request: 'The image service did not return a usable result.',
  save: 'The image was generated but could not be saved. Check available space and write access.',
}

export async function runImageRequest(
  scope: ImageToolScope, input: { prompt: string; size?: string; references?: string[] },
  signal: AbortSignal, selected: ImageSource | undefined,
) {
  let stage: keyof typeof failure = 'account'
  try {
    signal.throwIfAborted()
    if (!selected || getImageSource() !== selected) throw new Error('unavailable')
    stage = 'references'
    const references = await readReferences(scope.workDir, input.references ?? [], scope.getImages?.() ?? [], signal)
    signal.throwIfAborted()
    stage = 'directory'
    const directory = await outputDirectory(scope.workDir)
    signal.throwIfAborted()
    stage = 'account'
    if (getImageSource() !== selected) throw new Error('changed')
    const source = await resolveImageSource(selected.id)
    signal.throwIfAborted()
    if (getImageSource() !== selected) throw new Error('changed')
    stage = 'request'
    const bytes = await generateImage(source, {
      prompt: input.prompt, size: input.size, references, signal, isCurrent: () => getImageSource() === selected,
    })
    stage = 'save'
    const path = await saveImage(directory, bytes, signal)
    const link = path.replaceAll('\\', '/').replaceAll('<', '%3C').replaceAll('>', '%3E')
    return { content: [{ type: 'text' as const, text: `Saved: ${path}\nUse this path for further edits. Show in the reply: ![Image](<${link}>)` }] }
  } catch (error) {
    const reason = signal.aborted ? 'Image request cancelled or timed out.'
      : error instanceof ImageFileError || error instanceof ImageProviderError ? error.message : failure[stage]
    console.warn('[ImageGeneration] Image request failed', { stage, aborted: signal.aborted, reason })
    return { isError: true, content: [{ type: 'text' as const, text: `${reason} Do not retry automatically.` }] }
  }
}
