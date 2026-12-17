/** Which root a version runs from under the deployment's support files, publishing a variant when needed. */

import { randomUUID } from 'crypto'
import { existsSync, promises as fsp } from 'fs'
import { dirname, join } from 'path'
import type { CliToolContext } from './context'
import { ASAR_FILE, physicalFiles } from './physical-files'
import { removeTree, setTreeReadOnly, type CliToolVersionRecord } from './state'
import {
  assertRealDirectories, assertSupportFiles, copyPackageTree, loadSupportFiles, placeSupportFiles,
  supportDigest, supportError, supportExpectations, supportPathExists, type SupportCheck,
} from './support-files'

/** The support files a version runs with: which copy, and the check its launchers make. */
export interface SupportSelection {
  supportDigest?: string
  supportVariant?: true
  supportCheck?: SupportCheck | null
}

export function hasRequiredSupport(ctx: CliToolContext): boolean {
  const config = ctx.supportFilesConfig
  return config !== undefined && (!Array.isArray(config.files) || config.files.length > 0)
}

export async function readSupportFiles(ctx: CliToolContext): ReturnType<typeof loadSupportFiles> {
  return ctx.supportFiles ??= await loadSupportFiles(ctx.supportFilesConfig, ctx.log)
}

export function variantParent(dir: string): string {
  return `support/${dir.slice('store/'.length)}`
}

export async function selectSupport(ctx: CliToolContext, record: CliToolVersionRecord): Promise<SupportSelection> {
  if (record.external || (!ctx.supportFilesConfig && !record.baseSupportDigest)) return {}
  const files = await readSupportFiles(ctx)
  if (files.length === 0 && !record.baseSupportDigest) return {}
  const expected = supportExpectations(files)
  const digest = supportDigest(expected)
  ctx.canonicalRoot ??= await fsp.realpath(ctx.root)
  const base = join(ctx.canonicalRoot, record.dir)
  const required = files.length > 0
  if (required) await assertSupportPackage(base, record)
  if (digest === record.baseSupportDigest) {
    const supportCheck = { root: base, files: expected }
    if (required) await assertSupportFiles(supportCheck)
    return { supportDigest: digest, ...(required ? { supportCheck } : {}) }
  }

  const parent = join(ctx.canonicalRoot, variantParent(record.dir))
  const target = join(parent, digest)
  const supportCheck = { root: target, files: expected }
  if (!(required ? await supportPathExists(target) : existsSync(target))) {
    const staging = join(ctx.canonicalRoot, 'staging', randomUUID())
    let published = false
    try {
      await fsp.mkdir(staging, { recursive: true })
      if (required) await assertRealDirectories(staging)
      await copyPackageTree(base, staging)
      await placeSupportFiles(staging, files, ctx.log)
      if (required) {
        await assertSupportPackage(staging, record)
        await assertSupportFiles({ ...supportCheck, root: staging })
      }
      await fsp.mkdir(parent, { recursive: true })
      if (required) await assertRealDirectories(parent)
      await fsp.rename(staging, target)
      published = true
      await setTreeReadOnly(target, true, ctx.platform)
    } catch (error) {
      await removeTree(published ? target : staging, ctx.platform).catch(() => undefined)
      throw error
    }
  }
  if (required) {
    await assertSupportPackage(target, record)
    await assertSupportFiles(supportCheck)
  }
  return { supportDigest: digest, supportVariant: true, ...(required ? { supportCheck } : {}) }
}

export async function readSupportMarker(path: string): Promise<string> {
  const stat = await fsp.lstat(path)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 64) throw supportError()
  const marker = await fsp.readFile(path, 'utf-8')
  if (!/^[0-9a-f]{64}$/.test(marker)) throw supportError()
  return marker
}

export async function assertSupportPackage(root: string, record: Pick<CliToolVersionRecord, 'commands' | 'asar'>): Promise<void> {
  await assertRealDirectories(record.asar ? root : join(root, 'payload'))
  if (!(await fsp.lstat(join(root, 'manifest.json'))).isFile()) throw supportError()
  if (record.asar) {
    const fs = physicalFiles()
    const path = join(root, ASAR_FILE)
    const stat = await fs.lstat(path)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== record.asar.size || await fs.realpath(path) !== path) throw supportError()
    return
  }
  for (const { entry } of record.commands) {
    const path = join(root, 'payload', entry)
    await assertRealDirectories(dirname(path))
    if (!(await fsp.lstat(path)).isFile() || await fsp.realpath(path) !== path) throw supportError()
  }
}
