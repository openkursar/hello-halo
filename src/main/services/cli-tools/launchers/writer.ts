/** Keeps `tools/<id>/` in line with state: each usable tool's launchers, preloads and installation record. */

import { randomUUID } from 'crypto'
import { existsSync, promises as fsp } from 'fs'
import { basename, dirname, join } from 'path'
import type { CliToolContext } from '../context'
import { ASAR_FILE } from '../physical-files'
import { isCliToolError } from '../contract/errors'
import {
  currentToolRecords, LAUNCH_FORMAT, sha256, writeFileAtomic,
  type CliToolInstallRecord, type CliToolState, type CliToolVersionRecord,
} from '../state'
import { renderSupportPreload, supportError, type SupportCheck } from '../support-files'
import { hasRequiredSupport, readSupportFiles, selectSupport, variantParent, type SupportSelection } from '../support-variants'
import { ARGV_PRELOAD_FILE, launcherFiles, renderArgvPreload } from './shims'
import { credentialPreloadFile, renderCredentialPreload, sourceMayBind, type CliCredentialBinding } from './credentials'

interface LauncherTarget {
  command: string
  entry: string
  direct?: true
  fingerprint?: string
  credential?: CliCredentialBinding
  supportDigest?: string
  supportCheck?: SupportCheck | null
}

/**
 * Whether `link` is a link to `target`. A stale link is removed, never
 * followed; anything else at that path is left alone and reported.
 */
async function linksTo(link: string, target: string): Promise<boolean> {
  const stat = await fsp.lstat(link).catch(() => null)
  if (!stat) return false
  if (!stat.isSymbolicLink()) throw new Error('the runtime link path is taken by something else')
  const normalize = (value: string) => value.replace(/^\\\\\?\\/, '').replace(/[\\/]+$/, '').toLowerCase()
  if (normalize(await fsp.readlink(link)) === normalize(target)) return true
  await fsp.unlink(link)
  return false
}

/** Absolute launcher path of one command of a usable tool. */
export function launcherPath(ctx: CliToolContext, toolId: string, command: string, shell: 'sh' | 'cmd' = 'sh'): string {
  return ctx.path('tools', toolId, 'bin', shell === 'cmd' ? `${command}.cmd` : command)
}

/** Earlier builds kept per-session command views, pins and catalog guide texts; nothing reads them now. */
export async function removeLegacyViews(ctx: CliToolContext): Promise<void> {
  for (const name of ['views', 'locks', 'guides']) {
    if (existsSync(ctx.path(name))) await fsp.rm(ctx.path(name), { recursive: true, force: true })
  }
}

/** The installation record of a tool's launchers, or null when it has none. */
export async function readInstallRecord(ctx: CliToolContext, toolId: string): Promise<CliToolInstallRecord | null> {
  try {
    const record = JSON.parse(await fsp.readFile(ctx.path('tools', toolId, 'install.json'), 'utf-8')) as CliToolInstallRecord
    return record?.schema === 1 && record.toolId === toolId && typeof record.installId === 'string' ? record : null
  } catch {
    return null
  }
}

export async function recordSkillLocation(
  ctx: CliToolContext,
  toolId: string,
  installId: string,
  skill: { name: string; path: string } | null,
): Promise<boolean> {
  const record = await readInstallRecord(ctx, toolId)
  if (!record || record.installId !== installId) return false
  if (JSON.stringify(record.skill ?? null) === JSON.stringify(skill)) return true
  const next: CliToolInstallRecord = { ...record }
  if (skill) next.skill = skill
  else delete next.skill
  await writeFileAtomic(ctx.path('tools', toolId, 'install.json'), `${JSON.stringify(next, null, 2)}\n`)
  return true
}

/**
 * Write launchers for the current version of every usable tool and remove
 * those of every other tool. A tool whose launchers cannot be written keeps
 * the ones it had; the failure is logged and the next change retries.
 */
export async function syncLaunchersLocked(ctx: CliToolContext, state: CliToolState): Promise<void> {
  const runtimeMissing = !existsSync(ctx.runtimePath)
  if (runtimeMissing) ctx.log.error('[CliTools] Runtime executable is missing; runtime launcher updates skipped')
  const wanted = new Set<string>()
  let invalidDeployment = false
  for (const { id, tool, record } of currentToolRecords(state)) {
    if (!tool.installId) continue
    if (record.nativePlatform && (record.nativePlatform !== `${ctx.platform}-${ctx.arch}` ||
        record.source !== 'catalog' || !record.bundle || record.external)) {
      ctx.log.error('[CliTools] Native launchers removed: incompatible platform or missing catalog provenance', { tool: id })
      continue
    }
    wanted.add(id)
    if (runtimeMissing && !record.nativePlatform) continue
    try {
      let support: SupportSelection = {}
      if (!record.nativePlatform && !record.external && (hasRequiredSupport(ctx) || record.baseSupportDigest)) {
        try {
          if (invalidDeployment) throw supportError()
          await readSupportFiles(ctx).catch(error => {
            invalidDeployment = true
            throw error
          })
          support = await selectSupport(ctx, record)
        } catch {
          support = { supportCheck: null }
          if (!invalidDeployment) ctx.log.error('[CliTools] Managed command blocked: required support files could not be verified', { tool: id })
        }
      }
      const targets = launcherTargets(ctx, id, record, support)
      const launchKey = sha256(JSON.stringify({
        v: LAUNCH_FORMAT, platform: ctx.platform, runtime: ctx.runtimePath, installId: tool.installId,
        version: tool.current, integrity: record.integrity, targets,
      }))
      const existing = await readInstallRecord(ctx, id)
      if (existing?.launchKey !== launchKey) {
        await writeToolLaunchers(ctx, id, tool.installId, tool.current!, record, targets, launchKey, existing)
      }
      if (record.dir) ctx.launched.add(record.dir)
    } catch (err) {
      ctx.log.error('[CliTools] Launchers could not be written; the tool keeps its earlier ones', {
        tool: id,
        code: isCliToolError(err) ? err.code : (err as NodeJS.ErrnoException).code ?? 'UNEXPECTED',
      })
    }
  }
  let names: string[] = []
  try {
    names = await fsp.readdir(ctx.path('tools'))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  for (const name of names) {
    if (wanted.has(name)) continue
    try {
      await fsp.rm(ctx.path('tools', name), { recursive: true, force: true })
      if (!name.startsWith('.')) ctx.log.log('[CliTools] Launchers removed', { tool: name })
    } catch (err) {
      ctx.log.error('[CliTools] Launchers could not be removed now; retrying on the next change', {
        tool: name, code: (err as NodeJS.ErrnoException).code,
      })
    }
  }
}

function launcherTargets(ctx: CliToolContext, id: string, record: CliToolVersionRecord, support: SupportSelection): LauncherTarget[] {
  if (record.external) {
    const external = record.external
    return record.commands.map(command => ({
      command: command.name,
      entry: external.path,
      ...(external.interpreter === null ? { direct: true as const } : {}),
      fingerprint: external.sha256,
    }))
  }
  if (record.nativePlatform) {
    return record.commands.map(command => ({
      command: command.name, entry: ctx.path(record.dir, 'payload', command.entry), direct: true,
    }))
  }
  const credential = sourceMayBind(record.source) ? ctx.bindings.get(id) : undefined
  const { supportDigest, supportCheck, supportVariant } = support
  const dir = supportVariant && supportDigest && /^[0-9a-f]{64}$/.test(supportDigest)
    ? `${variantParent(record.dir)}/${supportDigest}` : record.dir
  return record.commands.map(command => ({
    command: command.name,
    entry: supportCheck === null ? '' : join(supportCheck?.root ??
      join(supportDigest ? ctx.canonicalRoot ?? ctx.root : ctx.root, dir), record.asar ? ASAR_FILE : 'payload', command.entry),
    ...(credential && supportCheck !== null ? { credential } : {}),
    ...(supportDigest ? { supportDigest } : {}),
    ...(supportCheck !== undefined ? { supportCheck } : {}),
  }))
}

/**
 * The runtime path Windows launchers name. cmd.exe can misread a non-ASCII
 * path in a batch file, so a runtime in such a folder is reached through a
 * junction under the store root, which a launcher names by a plain-ASCII
 * relative path. Anything that keeps the junction from being made leaves the
 * real path in the launchers.
 */
async function launcherRuntimePath(ctx: CliToolContext): Promise<string> {
  if (ctx.platform !== 'win32' || /^[\x20-\x7e]*$/.test(ctx.runtimePath)) return ctx.runtimePath
  const target = dirname(ctx.runtimePath)
  const link = ctx.path('runtime', sha256(target).slice(0, 16))
  try {
    if (!(await linksTo(link, target))) {
      await fsp.mkdir(dirname(link), { recursive: true })
      await fsp.symlink(target, link, 'junction').catch(async (err: NodeJS.ErrnoException) => {
        if (err.code !== 'EEXIST' || !(await linksTo(link, target))) throw err
      })
      await removeOtherRuntimeLinks(ctx, basename(link))
    }
    return join(link, basename(ctx.runtimePath))
  } catch (err) {
    ctx.log.error('[CliTools] Runtime link could not be created', {
      message: err instanceof Error ? err.message : String(err),
    })
    return ctx.runtimePath
  }
}

/**
 * Remove the links earlier install folders left under `runtime/`. Only links
 * go, never what they point to; a launcher still naming one fails like one
 * whose install folder was removed, and is rewritten by this pass.
 */
async function removeOtherRuntimeLinks(ctx: CliToolContext, keep: string): Promise<void> {
  const names = await fsp.readdir(ctx.path('runtime')).catch(() => [] as string[])
  for (const name of names) {
    if (name === keep) continue
    const link = ctx.path('runtime', name)
    const stat = await fsp.lstat(link).catch(() => null)
    if (!stat?.isSymbolicLink()) continue
    await fsp.unlink(link).catch((err: NodeJS.ErrnoException) => {
      ctx.log.error('[CliTools] Earlier runtime link could not be removed', { code: err.code })
    })
  }
}

/**
 * Build a tool's launcher directory beside the live one and swap it in, so
 * a command started meanwhile finds either the old set or the new one, never
 * half of each. The skill location carries over within one installation.
 */
async function writeToolLaunchers(
  ctx: CliToolContext,
  id: string,
  installId: string,
  version: string,
  record: CliToolVersionRecord,
  targets: LauncherTarget[],
  launchKey: string,
  existing: CliToolInstallRecord | null,
): Promise<void> {
  const dir = ctx.path('tools', id)
  const binDir = join(dir, 'bin')
  const tmp = ctx.path('tools', `.tmp-${randomUUID()}`)
  const old = ctx.path('tools', `.old-${randomUUID()}`)
  try {
    await fsp.mkdir(join(tmp, 'bin'), { recursive: true })
    // Launchers name their preloads by final path, where the directory lands after the swap.
    if (!record.nativePlatform) await fsp.writeFile(join(tmp, ARGV_PRELOAD_FILE), renderArgvPreload(), 'utf-8')
    const preloadPath = join(dir, ARGV_PRELOAD_FILE)
    const runtimePath = record.nativePlatform ? '' : await launcherRuntimePath(ctx)
    for (const [index, target] of targets.entries()) {
      let supportPreloadPath: string | undefined
      if (target.supportCheck !== undefined) {
        const file = `support-${index}.cjs`
        await fsp.writeFile(join(tmp, file), renderSupportPreload(target.supportCheck), 'utf-8')
        supportPreloadPath = join(dir, file)
      }
      let credentialPreloadPath: string | undefined
      if (target.credential) {
        const file = credentialPreloadFile(index)
        await fsp.writeFile(join(tmp, file), renderCredentialPreload(target.credential), 'utf-8')
        credentialPreloadPath = join(dir, file)
      }
      const paths = {
        runtimePath, preloadPath, supportPreloadPath, credentialPreloadPath, binDir,
        entryPath: target.supportCheck === null ? supportPreloadPath! : target.entry,
        direct: target.direct === true,
      }
      for (const file of launcherFiles(ctx.platform, target.command, paths)) {
        await fsp.writeFile(join(tmp, 'bin', file.name), file.content, { encoding: 'utf-8', mode: file.executable ? 0o755 : 0o644 })
      }
    }
    const install: CliToolInstallRecord = {
      schema: 1,
      toolId: id,
      installId,
      version,
      integrity: record.integrity,
      launchKey,
      commands: targets.map(({ command }) => ({
        name: command,
        launcher: launcherPath(ctx, id, command),
        ...(ctx.platform === 'win32' ? { cmdLauncher: launcherPath(ctx, id, command, 'cmd') } : {}),
      })),
      ...(existing?.installId === installId && existing.skill ? { skill: existing.skill } : {}),
    }
    await fsp.writeFile(join(tmp, 'install.json'), `${JSON.stringify(install, null, 2)}\n`, 'utf-8')
    const replacing = existsSync(dir)
    if (replacing) await fsp.rename(dir, old)
    try {
      await fsp.rename(tmp, dir)
    } catch (err) {
      if (replacing) await fsp.rename(old, dir).catch(() => undefined)
      throw err
    }
    if (replacing) await fsp.rm(old, { recursive: true, force: true }).catch(() => undefined)
    ctx.log.log('[CliTools] Launchers written', { tool: id, version, commands: targets.length })
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => undefined)
  }
}
