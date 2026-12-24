/** Registered existing programs: recorded by path and fingerprint, never copied, changed or deleted. */

import { createHash } from 'crypto'
import { promises as fsp } from 'fs'
import { isAbsolute } from 'path'
import { externalCliToolId } from '../../../shared/types/cli-tools'
import type { CliToolContext } from './context'
import { CliToolError, isCliToolError } from './contract/errors'
import { assertToolOrigin, COMMAND_NAME_PATTERN, EXTERNAL_VERSION, type CliToolRecord, type CliToolState } from './state'

export interface RegisterExternalOptions {
  path: string
  interpreter: 'halo-node' | null
  command: string
  name: string
  description?: string
  /** Attach to an installed tool instead of creating `external.<command>`. */
  toolId?: string
}

const TOOL_ID_PATTERN = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/
const SCRIPT_EXTENSIONS = /\.(c|m)?js$/i
const WINDOWS_EXECUTABLE = /\.(exe|cmd|bat|com)$/i

async function fileSha256(path: string): Promise<string> {
  const hash = createHash('sha256')
  const handle = await fsp.open(path, 'r')
  try {
    const buffer = Buffer.alloc(1024 * 1024)
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
      if (bytesRead === 0) break
      hash.update(buffer.subarray(0, bytesRead))
    }
  } finally {
    await handle.close()
  }
  return hash.digest('hex')
}

/** Fingerprint a program file; EXTERNAL_INVALID when it is not a usable file. */
async function fingerprint(ctx: CliToolContext, path: string, interpreter: 'halo-node' | null) {
  if (!isAbsolute(path) || /[\r\n\0]/.test(path)) throw new CliToolError('EXTERNAL_INVALID', 'program path must be absolute')
  const stat = await fsp.stat(path).catch(() => null)
  if (!stat?.isFile()) throw new CliToolError('EXTERNAL_INVALID', 'program path is not a file')
  if (interpreter === 'halo-node') {
    if (!SCRIPT_EXTENSIONS.test(path)) throw new CliToolError('EXTERNAL_INVALID', 'only .js, .mjs or .cjs scripts run on the bundled Node')
  } else if (ctx.platform === 'win32') {
    if (!WINDOWS_EXECUTABLE.test(path)) throw new CliToolError('EXTERNAL_INVALID', 'program is not an executable file')
  } else if ((stat.mode & 0o111) === 0) {
    throw new CliToolError('EXTERNAL_INVALID', 'program is not executable')
  }
  return { sha256: await fileSha256(path), size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs) }
}

export async function registerExternal(ctx: CliToolContext, options: RegisterExternalOptions): Promise<{ id: string; current: string | null }> {
  if (!COMMAND_NAME_PATTERN.test(options.command)) {
    throw new CliToolError('EXTERNAL_INVALID', 'command name must be lowercase letters, digits, . _ - and not start with halo-')
  }
  const name = options.name.trim()
  if (!name || name.length > 128) throw new CliToolError('EXTERNAL_INVALID', 'display name is required (max 128)')
  const description = options.description?.trim().slice(0, 1024)
  const id = options.toolId ?? externalCliToolId(options.command)
  if (!TOOL_ID_PATTERN.test(id) || id.length > 128) throw new CliToolError('EXTERNAL_INVALID', 'tool id is not valid')
  const state = await ctx.readState()
  assertToolOrigin(state.tools[id], 'external', EXTERNAL_VERSION)
  const fp = await fingerprint(ctx, options.path, options.interpreter)
  if (options.toolId && !state.tools[id]) throw new CliToolError('NOT_FOUND', `${id} is not installed`)
  const tool: CliToolRecord = state.tools[id] ?? { current: null, revoked: false, versions: {} }
  if (tool.versions[EXTERNAL_VERSION]) {
    throw new CliToolError('VERSION_CONFLICT', `${id} already has a registered program; remove it first`)
  }
  tool.versions[EXTERNAL_VERSION] = {
    integrity: `sha256-${Buffer.from(fp.sha256, 'hex').toString('base64')}`,
    archiveSha256: '',
    dir: '',
    source: 'external',
    importedAt: new Date().toISOString(),
    commands: [{ name: options.command, entry: options.path }],
    name,
    ...(description ? { description } : {}),
    external: {
      path: options.path,
      interpreter: options.interpreter,
      ...fp,
      registeredAt: new Date().toISOString(),
    },
  }
  if (tool.current === null) tool.current = EXTERNAL_VERSION
  state.tools[id] = tool
  await ctx.writeState(state)
  ctx.log.log('[CliTools] Registered existing program', { tool: id, interpreter: options.interpreter ?? 'direct' })
  return { id, current: tool.current }
}

export async function reconfirmExternal(ctx: CliToolContext, id: string): Promise<void> {
  const state = await ctx.readState()
  const record = state.tools[id]?.versions[EXTERNAL_VERSION]
  if (!record?.external) throw new CliToolError('NOT_FOUND', `${id} has no registered program`)
  const fp = await fingerprint(ctx, record.external.path, record.external.interpreter)
    .catch(err => {
      throw isCliToolError(err) && err.code === 'EXTERNAL_INVALID'
        ? new CliToolError('NOT_FOUND', 'the registered program is missing or unusable')
        : err
    })
  record.external = { ...record.external, ...fp }
  delete record.external.changed
  record.integrity = `sha256-${Buffer.from(fp.sha256, 'hex').toString('base64')}`
  await ctx.writeState(state)
  ctx.log.log('[CliTools] Registered program re-confirmed', { tool: id })
}

/**
 * Check the current registered programs: size and mtime first, the hash
 * only when they moved. A missing or different file is marked changed (and
 * so loses its launcher); an identical one just refreshes its stamp.
 * Returns true when `state` changed; the caller writes it.
 */
export async function checkExternals(ctx: CliToolContext, state: CliToolState): Promise<boolean> {
  let dirty = false
  for (const [id, tool] of Object.entries(state.tools)) {
    const record = tool.current ? tool.versions[tool.current] : undefined
    const ext = record?.external
    if (!ext || ext.changed) continue
    const stat = await fsp.stat(ext.path).catch(() => null)
    if (!stat?.isFile()) {
      ext.changed = 'missing'
      dirty = true
      ctx.log.error('[CliTools] Registered program is missing; held back until re-confirmed', { tool: id })
      continue
    }
    if (stat.size === ext.size && Math.trunc(stat.mtimeMs) === ext.mtimeMs) continue
    const sha = await fileSha256(ext.path).catch(() => null)
    if (sha === ext.sha256) {
      ext.size = stat.size
      ext.mtimeMs = Math.trunc(stat.mtimeMs)
    } else {
      ext.changed = 'modified'
      ctx.log.error('[CliTools] Registered program changed; held back until re-confirmed', { tool: id })
    }
    dirty = true
  }
  return dirty
}
