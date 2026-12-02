/** Package import as one transaction: staging, every package check, support placement, publish and the bundle's records. */

import { randomUUID } from 'crypto'
import { existsSync, promises as fsp } from 'fs'
import { join } from 'path'
import type { CliToolContext } from './context'
import { extractPackageArchive } from './contract/archive'
import { CliToolError, isCliToolError } from './contract/errors'
import { assertManifestSupported, parseCliManifest, type CliManifest } from './contract/manifest'
import { inspectPayload, integrityShortHex } from './contract/payload'
import type { VerifiedBundle } from './contract/bundle'
import { orderSemver } from '../../../shared/semver'
import { setTreeReadOnly, type CliToolRecord, type CliToolSource, type CliToolState, type CliToolVersionRecord } from './state'
import {
  assertRealDirectories, assertSupportFiles, BASE_SUPPORT_FILE, placeSupportFiles, supportDigest, supportError,
  supportExpectations, supportPathExists,
} from './support-files'
import { assertSupportPackage, readSupportFiles, readSupportMarker, selectSupport } from './support-variants'
import { deleteStoreDir } from './lifecycle'
import {
  cliSkillName, hasSkillCopy, pruneSkills, readGuideHead, resolveSkillDescription, splitGuide, storeSkillFiles,
  type CliToolSkillSummary,
} from './skills'

/** What a package would install, read in staging without running any of it. */
export interface PackagePreview {
  id: string
  version: string
  name?: string
  description?: string
  commands: string[]
  platforms: string[]
  minNode?: string
  sideEffects?: CliManifest['sideEffects']
  auth?: NonNullable<CliManifest['auth']>['method']
  archiveSha256: string
  integrity: string
  archiveBytes: number
  payloadBytes: number
  files: number
  /** The skill the package would get before any administrator text. */
  skill: CliToolSkillSummary
}

export interface ImportOptions {
  source: CliToolSource
  /** Expected archive sha256 hex (e.g. from a catalog); mismatch is DIGEST_MISMATCH. */
  expectedArchiveSha256?: string
  /** Expected payload integrity (e.g. from a catalog); mismatch is DIGEST_MISMATCH. */
  expectedIntegrity?: string
  /** Tool id and version the package must declare (e.g. the catalog entry it was fetched for). */
  expectedTool?: { id: string; version: string }
  /** Make the imported version current (default true). */
  activate?: boolean
  /**
   * The verified delivery bundle the archive came from. Its revision and
   * skill are recorded on the version, also when identical content is
   * already installed, which then needs no reinstall.
   */
  bundle?: Pick<VerifiedBundle, 'revision' | 'sha256' | 'skill'>
}

export interface ImportResult {
  id: string
  version: string
  integrity: string
  /** False when the identical content was already installed. */
  installed: boolean
  current: string | null
  previous: string | null
}

function versionDir(id: string, version: string, integrity: string): string {
  return `store/${id}/${version}-${integrityShortHex(integrity)}`
}

/**
 * Extract into `staging` and run every check an import runs: digests,
 * manifest, host support, paths, the pure-JS rule, entries and guide. Files
 * are only read and hashed; nothing in the package is executed.
 */
async function stagePackage(
  ctx: CliToolContext,
  archivePath: string,
  staging: string,
  options: Pick<ImportOptions, 'expectedArchiveSha256' | 'expectedIntegrity' | 'expectedTool'>,
  onStage: (stage: string) => void = () => undefined,
  onLabel: (label: string) => void = () => undefined,
) {
  onStage('extract')
  const archive = await extractPackageArchive(archivePath, staging, ctx.limits)
  if (options.expectedArchiveSha256 && options.expectedArchiveSha256.toLowerCase() !== archive.archiveSha256) {
    throw new CliToolError('DIGEST_MISMATCH', 'package archive digest differs from the expected digest')
  }

  onStage('manifest')
  const manifest = parseCliManifest(await fsp.readFile(join(staging, 'manifest.json'), 'utf-8'))
  const label = `${manifest.id}@${manifest.version}`
  onLabel(label)
  const expected = options.expectedTool
  if (expected && (expected.id !== manifest.id || expected.version !== manifest.version)) {
    throw new CliToolError('PACKAGE_INVALID', `package declares ${label}, expected ${expected.id}@${expected.version}`)
  }
  assertManifestSupported(manifest, {
    platform: ctx.platform,
    arch: ctx.arch,
    nodeVersion: ctx.runtimeNodeVersion,
  })

  onStage('payload')
  const payloadDir = join(staging, 'payload')
  if (!existsSync(payloadDir)) throw new CliToolError('PACKAGE_INVALID', 'package has no payload directory')
  const inspection = await inspectPayload(payloadDir)
  if (inspection.integrity !== manifest.integrity) {
    throw new CliToolError('DIGEST_MISMATCH', 'payload content differs from the manifest integrity')
  }
  if (options.expectedIntegrity && options.expectedIntegrity !== inspection.integrity) {
    throw new CliToolError('DIGEST_MISMATCH', 'payload content differs from the expected integrity')
  }
  for (const command of manifest.commands) {
    const stat = await fsp.lstat(join(payloadDir, command.entry)).catch(() => null)
    if (!stat?.isFile()) {
      throw new CliToolError('MANIFEST_INVALID', `entry of command "${command.name}" is not a packaged file`)
    }
  }
  if (manifest.guide) {
    const stat = await fsp.lstat(join(staging, manifest.guide)).catch(() => null)
    if (!stat?.isFile()) throw new CliToolError('MANIFEST_INVALID', 'guide is not a packaged file')
  }
  return { archive, manifest, inspection }
}

export async function previewPackage(ctx: CliToolContext, archivePath: string): Promise<PackagePreview> {
  const staging = ctx.path('staging', randomUUID())
  try {
    await fsp.mkdir(staging, { recursive: true })
    const { archive, manifest, inspection } = await stagePackage(ctx, archivePath, staging, {})
    const archiveBytes = (await fsp.stat(archivePath)).size
    const guide = manifest.guide ? await readGuideHead(join(staging, manifest.guide)) : null
    const skill = {
      name: cliSkillName(manifest.commands[0]?.name ?? manifest.id, manifest.id),
      ...resolveSkillDescription({
        package: guide ? splitGuide(guide.text).description : undefined,
        manifest: manifest.description,
        toolName: manifest.name ?? manifest.id,
      }),
    }
    return {
      id: manifest.id,
      version: manifest.version,
      ...(manifest.name ? { name: manifest.name } : {}),
      ...(manifest.description ? { description: manifest.description } : {}),
      commands: manifest.commands.map(c => c.name),
      platforms: manifest.platforms,
      ...(manifest.runtime.minNode ? { minNode: manifest.runtime.minNode } : {}),
      ...(manifest.sideEffects ? { sideEffects: manifest.sideEffects } : {}),
      ...(manifest.auth ? { auth: manifest.auth.method } : {}),
      archiveSha256: archive.archiveSha256,
      integrity: inspection.integrity,
      archiveBytes,
      payloadBytes: inspection.bytes,
      files: inspection.files,
      skill,
    }
  } finally {
    await setTreeReadOnly(staging, false, ctx.platform).catch(() => undefined)
    await fsp.rm(staging, { recursive: true, force: true }).catch(() => undefined)
  }
}

export async function importLocked(ctx: CliToolContext, archivePath: string, options: ImportOptions): Promise<ImportResult> {
  const started = Date.now()
  const txid = randomUUID()
  const stagingRoot = ctx.path('staging')
  const staging = join(stagingRoot, txid)
  let stage = 'prepare'
  const clock = new StageClock(started, stage)
  let published: string | null = null
  let label = '(unknown)'
  try {
    // No other import runs in this process, so anything left here is from a crash.
    await clock.time('cleanup', () => fsp.rm(stagingRoot, { recursive: true, force: true }))
    await fsp.mkdir(staging, { recursive: true })

    const { archive, manifest, inspection } = await stagePackage(ctx, archivePath, staging, options, s => {
      stage = clock.enter(s)
    }, l => {
      label = l
    })

    stage = clock.enter('publish')
    const state = await ctx.readState()
    const tool: CliToolRecord = state.tools[manifest.id] ?? { current: null, revoked: false, versions: {} }
    const existing = tool.versions[manifest.version]
    const activate = options.activate !== false
    if (existing) {
      if (existing.integrity !== inspection.integrity) {
        throw new CliToolError(
          'VERSION_CONFLICT',
          `${label} is already installed with different content; publish a new version instead`
        )
      }
      stage = clock.enter('support')
      await selectSupport(ctx, existing)
      await clock.time('cleanup', () => fsp.rm(staging, { recursive: true, force: true }))
      const previous = tool.current
      stage = clock.enter('bundle')
      const bundleChanged = options.bundle ? await applyBundle(ctx, label, existing, options.bundle) : false
      if (bundleChanged) dropDeliveryFailure(state, label)
      if (activate && tool.current !== manifest.version) tool.current = manifest.version
      if (bundleChanged || previous !== tool.current) await ctx.writeState(state)
      if (bundleChanged) await pruneSkills(ctx, state)
      ctx.log.log('[CliTools] Import matched an installed version', {
        tool: label, current: tool.current, ...(options.bundle ? { revision: options.bundle.revision, skillChanged: bundleChanged } : {}),
        ms: Date.now() - started, stages: clock.stop(),
      })
      return {
        id: manifest.id, version: manifest.version, integrity: inspection.integrity,
        installed: false, current: tool.current, previous,
      }
    }

    const dirRel = versionDir(manifest.id, manifest.version, inspection.integrity)
    const target = ctx.path(dirRel)
    let baseSupportDigest: string | undefined
    stage = clock.enter('support')
    const files = await readSupportFiles(ctx)
    if (state.pendingCleanup?.includes(dirRel) && (files.length ? await supportPathExists(target) : existsSync(target))) {
      if (files.length) await assertSupportPackage(join(await fsp.realpath(ctx.root), dirRel), manifest)
      const marker = join(target, BASE_SUPPORT_FILE)
      if (files.length && await supportPathExists(marker)) baseSupportDigest = await readSupportMarker(marker)
      else if (!files.length && existsSync(marker)) baseSupportDigest = (await fsp.readFile(marker, 'utf-8')).trim()
      await clock.time('cleanup', () => fsp.rm(staging, { recursive: true, force: true }))
    } else {
      if (files.length > 0) {
        const expected = supportExpectations(files)
        const canonicalRoot = ctx.canonicalRoot ??= await fsp.realpath(ctx.root)
        const canonicalStaging = join(canonicalRoot, 'staging', txid)
        await assertRealDirectories(canonicalStaging)
        await placeSupportFiles(canonicalStaging, files, ctx.log)
        await assertSupportFiles({ root: canonicalStaging, files: expected })
        baseSupportDigest = supportDigest(expected)
        await fsp.writeFile(join(staging, BASE_SUPPORT_FILE), baseSupportDigest, { flag: 'wx', mode: 0o444 })
        await fsp.mkdir(join(canonicalRoot, 'store', manifest.id), { recursive: true })
        await assertRealDirectories(join(canonicalRoot, 'store', manifest.id))
        if (await supportPathExists(target)) throw supportError()
      }
      stage = clock.enter('publish')
      await fsp.mkdir(ctx.path('store', manifest.id), { recursive: true })
      // Nothing refers to the target until state.json is written below.
      await deleteStoreDir(ctx, dirRel)
      await fsp.rename(staging, target)
      published = target
      await setTreeReadOnly(target, true, ctx.platform)
    }

    const previous = tool.current
    tool.versions[manifest.version] = {
      integrity: inspection.integrity,
      archiveSha256: archive.archiveSha256,
      dir: dirRel,
      source: options.source,
      importedAt: new Date().toISOString(),
      commands: manifest.commands.map(c => ({ name: c.name, entry: c.entry })),
      ...(baseSupportDigest ? { baseSupportDigest } : {}),
      ...(manifest.runtime.minNode ? { minNode: manifest.runtime.minNode } : {}),
      ...(manifest.guide ? { guide: manifest.guide } : {}),
      ...(manifest.sideEffects ? { sideEffects: manifest.sideEffects } : {}),
      ...(manifest.auth ? { auth: manifest.auth.method } : {}),
      ...(manifest.name ? { name: manifest.name } : {}),
      ...(manifest.description ? { description: manifest.description } : {}),
    }
    if (!published) await selectSupport(ctx, tool.versions[manifest.version])
    stage = clock.enter('bundle')
    if (options.bundle) await applyBundle(ctx, label, tool.versions[manifest.version], options.bundle)
    // Reinstalling content a pending cleanup still lists must not lose it later.
    if (state.pendingCleanup) {
      state.pendingCleanup = state.pendingCleanup.filter(d => d !== dirRel)
      if (state.pendingCleanup.length === 0) delete state.pendingCleanup
    }
    // The offered update is now installed (or overtaken): stop offering it until the next catalog read.
    if (tool.catalogUpdate && orderSemver(manifest.version, tool.catalogUpdate) >= 0) delete tool.catalogUpdate
    dropDeliveryFailure(state, label)
    if (activate || tool.current === null) tool.current = manifest.version
    state.tools[manifest.id] = tool
    stage = clock.enter('state')
    await ctx.writeState(state)
    published = null
    if (options.bundle) await pruneSkills(ctx, state)

    ctx.log.log('[CliTools] Imported package', {
      tool: label,
      source: options.source,
      files: inspection.files,
      bytes: inspection.bytes,
      current: tool.current,
      ms: Date.now() - started,
      stages: clock.stop(),
    })
    return {
      id: manifest.id, version: manifest.version, integrity: inspection.integrity,
      installed: true, current: tool.current, previous,
    }
  } catch (error) {
    const err = stage === 'support' ? supportError() : error
    if (published) {
      // State was not updated, so nothing references the new directory.
      await setTreeReadOnly(published, false, ctx.platform).catch(() => undefined)
      await fsp.rm(published, { recursive: true, force: true }).catch(() => undefined)
    }
    if (existsSync(staging)) {
      await setTreeReadOnly(staging, false, ctx.platform).catch(() => undefined)
      await fsp.rm(staging, { recursive: true, force: true }).catch(() => undefined)
    }
    ctx.log.error('[CliTools] Import failed; installed versions unchanged', {
      tool: label,
      stage,
      code: isCliToolError(err) ? err.code : 'UNEXPECTED',
      message: err instanceof Error ? err.message : String(err),
    })
    throw err
  }
}

/**
 * The import a verified bundle would be a no-op for: the version already took
 * this exact bundle, its files and an intact skill copy are in place, and nothing would change
 * the current version. Lets a caller skip extracting the package again.
 */
export async function matchInstalledBundle(
  ctx: CliToolContext,
  bundle: Pick<VerifiedBundle, 'id' | 'version' | 'revision' | 'sha256' | 'cli' | 'skill'>,
  activate: boolean,
): Promise<ImportResult | null> {
  const state = await ctx.readState()
  const tool = state.tools[bundle.id]
  const record = tool?.versions[bundle.version]
  if (!tool || !record || (record.source !== 'preset' && record.source !== 'catalog')) return null
  if (record.bundle?.sha256 !== bundle.sha256 || record.bundle.revision !== bundle.revision) return null
  if (record.integrity !== bundle.cli.integrity || record.skill?.sha256 !== bundle.skill?.sha256) return null
  if (activate && tool.current !== bundle.version) return null
  if (state.pendingCleanup?.includes(record.dir) || !existsSync(ctx.path(...record.dir.split('/')))) return null
  if (record.skill && !(await hasSkillCopy(ctx, record.skill))) return null
  return {
    id: bundle.id, version: bundle.version, integrity: record.integrity,
    installed: false, current: tool.current, previous: tool.current,
  }
}

/** Milliseconds an import spent per stage, for its log line; cleanup is counted on its own. */
class StageClock {
  private readonly spent: Record<string, number> = {}
  private since: number

  constructor(started: number, private name: string) {
    this.since = started
  }

  enter(name: string): string {
    this.close()
    this.name = name
    return name
  }

  async time<T>(name: string, task: () => Promise<T>): Promise<T> {
    const resume = this.name
    this.enter(name)
    try {
      return await task()
    } finally {
      this.enter(resume)
    }
  }

  stop(): Record<string, number> {
    this.close()
    return this.spent
  }

  private close(): void {
    const now = Date.now()
    this.spent[this.name] = (this.spent[this.name] ?? 0) + now - this.since
    this.since = now
  }
}

function dropDeliveryFailure(state: CliToolState, label: string): void {
  if (!state.deliveryFailures?.[label]) return
  delete state.deliveryFailures[label]
  if (Object.keys(state.deliveryFailures).length === 0) delete state.deliveryFailures
}

/**
 * Record a verified bundle on a preset or catalog version: its revision,
 * and its skill (stored first) or none. True when the record changed.
 */
async function applyBundle(
  ctx: CliToolContext,
  label: string,
  record: CliToolVersionRecord,
  bundle: NonNullable<ImportOptions['bundle']>,
): Promise<boolean> {
  if (record.source !== 'preset' && record.source !== 'catalog') {
    ctx.log.log('[CliTools] Bundle skill not applied to a version the user installed', { tool: label })
    return false
  }
  if (bundle.skill) await storeSkillFiles(ctx, bundle.skill)
  const before = JSON.stringify([record.bundle, record.skill])
  record.bundle = { revision: bundle.revision, sha256: bundle.sha256 }
  if (bundle.skill) record.skill = { sha256: bundle.skill.sha256, files: bundle.skill.files.size, source: bundle.skill.source }
  else delete record.skill
  return JSON.stringify([record.bundle, record.skill]) !== before
}
