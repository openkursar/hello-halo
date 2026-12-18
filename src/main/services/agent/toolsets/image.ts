import { z } from 'zod'
import { IMAGE_SERVER_ID } from '../../../../shared/apps/builtin-mcp'
import { getImageSource } from '../../ai-sources'
import { createSdkMcpServer, tool } from '../mcp/sdk-server'
import type { SessionState } from '../types'

const IMAGE_TIMEOUT_MS = 300_000
const description = 'Generate or edit raster images with the configured image model and save them as files.'

function imageSchema() {
  return {
    prompt: z.string().trim().min(1).max(32000).describe('Describe the image or the changes to make.'),
    references: z.array(z.string().trim().min(1).max(4096)).min(1).max(4).optional()
      .describe('For edits, supply the original workspace image path or attachment:1 for the first image in this message (1-based).'),
    size: z.string().regex(/^(auto|[1-9]\d{1,3}x[1-9]\d{1,3})$/).optional().describe('If needed, e.g. 1536x1024 for landscape or 1024x1536 for portrait.'),
  }
}
let schema: ReturnType<typeof imageSchema> | undefined

interface ImageContext {
  current?: () => SessionState | null
}
const contexts = new WeakMap<object, ImageContext>()

export function imageTools(workDir: string, signal?: AbortSignal): Record<string, unknown> {
  if (!getImageSource()) return {}
  const context: ImageContext = {}
  const generate = tool('image_generate', `${description} One image per call. Uses image quota.`, schema ??= imageSchema(),
    async (args, extra) => {
      try {
        const selected = getImageSource()
        const turn = context.current?.()
        const callSignal = extra && typeof extra === 'object' && 'signal' in extra ? extra.signal : undefined
        const signals = [signal ?? turn?.abortController.signal, callSignal].filter((value): value is AbortSignal => value instanceof AbortSignal)
        const requestSignal = AbortSignal.any([...signals, AbortSignal.timeout(IMAGE_TIMEOUT_MS)])
        const { runImageRequest } = await import('../../image-generation')
        return await runImageRequest({
          workDir,
          getImages: () => turn && turn === context.current?.() ? turn.images ?? [] : [],
        }, args, requestSignal, selected)
      } catch (error) {
        console.warn('[ImageGeneration] Could not start image request', { reason: error instanceof Error ? error.name : 'unknown' })
        return { isError: true, content: [{ type: 'text', text: 'Image generation could not start. Do not retry automatically.' }] }
      }
    })
  const server = createSdkMcpServer({ name: IMAGE_SERVER_ID, description, tools: [generate], toolCallTimeoutMs: IMAGE_TIMEOUT_MS + 10_000 })
  if (!signal) contexts.set(server, context)
  return { [IMAGE_SERVER_ID]: server }
}

// Bind to the actual consumer, never a conversation id that may be reused.
export function bindImageTurn(server: object, current: () => SessionState | null): boolean {
  const context = contexts.get(server)
  if (!context) return false
  context.current = current
  return true
}
