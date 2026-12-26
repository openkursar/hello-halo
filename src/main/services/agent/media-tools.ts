import { MEDIA_SERVER_ID } from '../../../shared/apps/builtin-mcp'
import type { EngineId } from '../../../shared/types/engine'
import { describeModelVision } from '../../../shared/constants/model-capabilities'
import { createMediaMcpServer } from './toolsets/media'
import type { ApiCredentials } from './types'

export interface MediaAccess {
  images: boolean
  sound: boolean
  pendingCodexAudio?: boolean
  denied?: readonly string[]
}

export function mediaAccess(credentials: Readonly<ApiCredentials>, engineId: EngineId, denied?: readonly string[]): MediaAccess {
  return {
    images: credentials.visionOverride ?? credentials.supportsVision ?? describeModelVision(null, credentials.model) ?? false,
    sound: credentials.audioInput === true && engineId === 'halo',
    pendingCodexAudio: credentials.audioInput === true && engineId === 'codex',
    denied,
  }
}

// A separate file reader must not sidestep even a path-scoped native Read restriction.
function deniesRead(rule: string): boolean {
  return /^(?:Read(?:\(|$)|mcp__media(?:$|__\*)|(?:mcp__media__)?(?:read|inspect)_media$|\*$)/.test(rule.trim())
}

// Digital humans prepare their server record before the session's global deny rules are available.
const builtins = new WeakSet<object>()

export function applyMediaRestrictions(servers: Record<string, unknown>, denied: readonly string[]): void {
  const server = servers[MEDIA_SERVER_ID]
  if (server && typeof server === 'object' && builtins.has(server) && denied.some(deniesRead)) {
    delete servers[MEDIA_SERVER_ID]
  }
}

// Only servers built here can be rebound. An installed server may use the same name.
const codexMedia = new WeakMap<object, { workDir: string; images: boolean; sound: boolean; signal?: AbortSignal }>()

export function bindCodexMediaAudio(servers: Record<string, unknown> | undefined, enabled: boolean): void {
  const server = servers?.[MEDIA_SERVER_ID]
  if (!servers || !server || typeof server !== 'object') return
  const binding = codexMedia.get(server)
  if (!binding || binding.sound === enabled) return
  const resolved = createMediaMcpServer(binding.workDir, binding.images, enabled, binding.signal)
  builtins.add(resolved)
  codexMedia.set(resolved, { ...binding, sound: enabled })
  servers[MEDIA_SERVER_ID] = resolved
}

export function buildMediaTools(
  workDir: string, installed: Record<string, unknown> | null | undefined, access: MediaAccess, signal?: AbortSignal,
) {
  if (installed && Object.hasOwn(installed, MEDIA_SERVER_ID)) return {}
  const { images, sound, denied } = access
  if (denied?.some(deniesRead)) return {}
  const server = createMediaMcpServer(workDir, images, sound, signal)
  builtins.add(server)
  if (access.pendingCodexAudio) codexMedia.set(server, { workDir, images, sound, signal })
  return { [MEDIA_SERVER_ID]: server }
}
