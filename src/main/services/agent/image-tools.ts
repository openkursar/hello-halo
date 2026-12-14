import { IMAGE_SERVER_ID } from '../../../shared/apps/builtin-mcp'
import { imageTools } from './toolsets/image'

/** Offer the built-in only when it won't replace a service selected by the caller. */
export function buildImageTools(
  workDir: string,
  installed: Record<string, unknown> | null,
  signal?: AbortSignal,
): Record<string, unknown> {
  if (installed && Object.hasOwn(installed, IMAGE_SERVER_ID)) return {}
  return imageTools(workDir, signal)
}
