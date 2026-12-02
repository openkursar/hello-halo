import { createHash, randomUUID } from 'node:crypto'
import { existsSync, promises as fsp } from 'fs'
import { dirname, join, sep } from 'path'
import { parse as parseYaml } from 'yaml'
import type { CliToolContext } from './context'
import { BUNDLE_SKILL_MAIN_MAX_BYTES, skillPackageSha256, type VerifiedBundle } from './contract/bundle'
import {
  currentToolRecords, currentToolsRevision, setTreeReadOnly, toolSkillFingerprint,
  type CliToolState, type CliToolVersionRecord,
} from './state'
import { launcherPath } from './launchers/writer'

/** Largest package guide read into a skill, in UTF-8 bytes; a bundle's SKILL.md has its own limit. */
export const GUIDE_MAX_BYTES = 64 * 1024

export type CliSkillSource = 'admin' | 'package' | 'manifest' | 'default'

/** A tool's skill as the management view and the import preview show it. */
export interface CliToolSkillSummary {
  name: string
  description: string
  source: CliSkillSource
}

export interface CliToolSkill {
  toolId: string
  /** The tool's installation on this device; recorded with the skill's location. */
  installId: string
  name: string
  /** The tool's own name, shown for the skill in place of its folder name. */
  displayName: string
  description: string
  body: string
  /** Fingerprint of the skill apart from the launcher paths it names, equal on every installation with this content. */
  contentKey: string
  /** The launcher paths the body names. */
  dependsOn: string[]
  /** The bundle skill's other files, paths relative to the skill folder. */
  attachments: Array<{ path: string; bytes: Buffer }>
}

const FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/

/** One line, never shortened: what the administrator wrote is what the agent reads. */
export function normalizeSkillDescription(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined
  const line = text.replace(/\s+/g, ' ').trim()
  return line || undefined
}

export function splitGuide(text: string): { description?: string; body: string } {
  const match = text.match(FRONTMATTER)
  if (!match) return { body: text.replace(/^\uFEFF/, '') }
  let description: string | undefined
  try {
    const data: unknown = parseYaml(match[1] ?? '')
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      description = normalizeSkillDescription((data as Record<string, unknown>).description)
    }
  } catch {
    description = undefined
  }
  const body = text.slice(match[0].length).replace(/^\s*\n/, '')
  return description ? { description, body } : { body }
}

export function resolveSkillDescription(input: {
  admin?: string
  package?: string
  manifest?: string
  toolName: string
}): { description: string; source: CliSkillSource } {
  const admin = normalizeSkillDescription(input.admin)
  if (admin) return { description: admin, source: 'admin' }
  const pkg = normalizeSkillDescription(input.package)
  if (pkg) return { description: pkg, source: 'package' }
  const manifest = normalizeSkillDescription(input.manifest)
  if (manifest) return { description: manifest, source: 'manifest' }
  return {
    description: normalizeSkillDescription(`Use the ${input.toolName} command-line tool.`)!,
    source: 'default',
  }
}

const SKILL_NAME_MAX = 64

const SKILL_NAME_PREFIX = 'halo'

/**
 * `halo-<command>-<tool id>`: one name for the tool on the whole computer, so
 * every Halo installation that has it shares one skill folder in the personal
 * skill folder (apps/manager keeps that folder's mark of who uses it). A tool
 * id cut to fit gets a digest. Ids that differ only in `.` and `-` fold into
 * one name; the second such tool finds the folder taken and gets no skill.
 */
export function cliSkillName(command: string, toolId: string): string {
  const fold = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  const head = (fold(command) || 'tool').slice(0, 24).replace(/-+$/, '')
  let slug = fold(toolId)
  const room = SKILL_NAME_MAX - SKILL_NAME_PREFIX.length - head.length - 2
  if (slug.length > room) {
    const digest = createHash('sha256').update(toolId).digest('hex').slice(0, 8)
    slug = `${slug.slice(0, Math.max(0, room - digest.length - 1)).replace(/-+$/, '')}-${digest}`.replace(/^-/, '')
  }
  return [SKILL_NAME_PREFIX, head, slug].filter(Boolean).join('-')
}

/** A skill description that names the command it belongs to. */
export function cliSkillDescription(command: string, description: string): string {
  return normalizeSkillDescription(`Companion skill for the ${command} command-line tool. ${description}`)!
}

export interface CliSkillLaunch {
  command: string
  /** Absolute launcher path for sh-family shells (Git Bash on Windows). */
  path: string
  /** Absolute launcher path for cmd.exe and PowerShell; Windows only. */
  cmdPath?: string
}

/**
 * The skill body: where the tool is, then the bundle's SKILL.md or the
 * package guide as written. The guide uses the bare command name, but the tool is not
 * on the shell's PATH, so the header names the file that command is.
 */
export function renderCliSkill(input: { toolId: string; launches: CliSkillLaunch[]; guide?: string }): string {
  const lines = [
    `<!-- Installed by Halo for ${input.toolId}. Halo rewrites this file when the tool changes. -->`,
    '',
    'Run the tool by the absolute path below, quoted, wherever the guide writes its command name:',
    '',
  ]
  for (const launch of input.launches) {
    lines.push(`- \`${launch.command}\`: \`${launch.path}\``)
    if (launch.cmdPath) lines.push(`  (cmd.exe and PowerShell: \`${launch.cmdPath}\`)`)
  }
  const guide = input.guide?.trim()
  lines.push('', guide || 'No usage guide was provided. Run the tool with `--help` to learn its commands.', '')
  return lines.join('\n')
}

// Skills written before tool skills were shared named their installation, and so did their folders.
const LEGACY_SKILL_HEADER = /^<!-- Installed by Halo for \S+ \(install ([a-z0-9]+)\)\. Halo rewrites this file/m
const SKILL_LAUNCHER = /^- `[^`]+`: `([^`]+)`$/gm

/**
 * Whether a skill folder is one this store's tools had before skills were
 * shared, and nothing else: its header names the installation, the folder
 * name ends with that installation, and every launcher it names is in the
 * store at `root`. A copy the user made under another name is never one.
 */
export function isLegacyCliSkillOfStore(text: string, folderName: string, root: string): boolean {
  const installId = LEGACY_SKILL_HEADER.exec(text)?.[1]
  if (!installId || !folderName.endsWith(`-${installId}`)) return false
  const tools = join(root, 'tools') + sep
  const paths = [...text.matchAll(SKILL_LAUNCHER)].map(match => match[1])
  return paths.length > 0 && paths.every(path => path.startsWith(tools))
}

/** Read only the beginning of a guide to find its frontmatter. */
export async function readGuideHead(path: string): Promise<{ text: string } | null> {
  const limit = 8 * 1024
  let handle: fsp.FileHandle | null = null
  try {
    handle = await fsp.open(path, 'r')
    const buffer = Buffer.alloc(limit + 1)
    const { bytesRead } = await handle.read(buffer, 0, limit + 1, 0)
    return { text: buffer.subarray(0, Math.min(bytesRead, limit)).toString('utf-8') }
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

/** Read a whole guide, up to the administrator guide limit. */
async function readGuide(path: string): Promise<string | null> {
  let handle: fsp.FileHandle | null = null
  try {
    handle = await fsp.open(path, 'r')
    const buffer = Buffer.alloc(GUIDE_MAX_BYTES)
    const { bytesRead } = await handle.read(buffer, 0, GUIDE_MAX_BYTES, 0)
    return buffer.subarray(0, bytesRead).toString('utf-8').replace(/\uFFFD+$/, '')
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

const SKILL_TREE_MAX_FILES = 2000
const SKILL_TREE_MAX_BYTES = 32 * 1024 * 1024

/** Read a stored skill directory: regular files only, within the bundle limits. */
async function readSkillTree(root: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>()
  let total = 0
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full, path)
        continue
      }
      if (!entry.isFile()) throw new Error('skill tree holds something other than files')
      const bytes = await fsp.readFile(full)
      total += bytes.byteLength
      if (files.size >= SKILL_TREE_MAX_FILES || total > SKILL_TREE_MAX_BYTES) throw new Error('skill tree exceeds its limits')
      files.set(path, bytes)
    }
  }
  await walk(root, '')
  return files
}

export function currentToolSkills(ctx: CliToolContext, state: CliToolState) {
  const tools = currentToolRecords(state).filter(({ tool }) => tool.installId)
  return {
    revision: state.currentToolsRevision ?? currentToolsRevision(state),
    skills: tools.map(({ id, tool, record }) => ({
      toolId: id,
      fingerprint: toolSkillFingerprint(tool, record),
      describe: () => renderToolSkill(ctx, id, tool.installId!, record),
    })),
  }
}

async function renderToolSkill(ctx: CliToolContext, id: string, installId: string, record: CliToolVersionRecord): Promise<CliToolSkill> {
  const command = record.commands[0].name
  const bundled = await readBundleSkill(ctx, id, record)
  const attachments: CliToolSkill['attachments'] = []
  let text: string | null = null
  let description: { description: string }
  if (bundled) {
    text = bundled.get('SKILL.md')!.toString('utf-8')
    for (const [path, bytes] of bundled) if (path !== 'SKILL.md') attachments.push({ path, bytes })
    description = resolveSkillDescription({
      admin: splitGuide(text).description,
      manifest: record.description,
      toolName: record.name ?? id,
    })
  } else {
    const packagePath = packageGuidePath(ctx, record)
    if (packagePath) {
      text = await readGuide(packagePath)
      if (text === null) ctx.log.error('[CliTools] Package guide unreadable; the skill names only the tool', { tool: id })
    }
    description = resolveSkillDescription({
      package: text === null ? undefined : splitGuide(text).description,
      manifest: record.description,
      toolName: record.name ?? id,
    })
  }
  const launches = record.commands.map(({ name }) => ({
    command: name,
    path: launcherPath(ctx, id, name),
    ...(ctx.platform === 'win32' ? { cmdPath: launcherPath(ctx, id, name, 'cmd') } : {}),
  }))
  const guide = text === null ? undefined : splitGuide(text).body
  const name = cliSkillName(command, id)
  const skillDescription = cliSkillDescription(command, description.description)
  // The same tool content on another installation differs only in where its launchers are.
  const placeholders = launches.map(launch => ({ command: launch.command, path: `<${launch.command}>`, ...(launch.cmdPath ? { cmdPath: `<${launch.command}.cmd>` } : {}) }))
  const contentKey = createHash('sha256').update(JSON.stringify([
    name, skillDescription, renderCliSkill({ toolId: id, launches: placeholders, guide }),
    attachments.map(file => [file.path, createHash('sha256').update(file.bytes).digest('hex')]),
  ])).digest('hex')
  return {
    toolId: id,
    installId,
    name,
    displayName: record.name ?? id,
    description: skillDescription,
    attachments,
    body: renderCliSkill({ toolId: id, launches, guide }),
    contentKey,
    // The launchers run this installation's runtime: without it the skill names a tool that cannot start.
    dependsOn: [...launches.flatMap(launch => [launch.path, ...(launch.cmdPath ? [launch.cmdPath] : [])]), ctx.runtimePath],
  }
}

/** Absolute path of a version's package guide, or null when it has none. */
function packageGuidePath(ctx: CliToolContext, record: CliToolVersionRecord): string | null {
  return record.guide && !record.external ? join(ctx.path(...record.dir.split('/')), ...record.guide.split('/')) : null
}

/** A version's bundle skill files, checked against their digest; null when it has none or they do not check out. */
async function readBundleSkill(ctx: CliToolContext, id: string, record: CliToolVersionRecord): Promise<Map<string, Buffer> | null> {
  if (!record.skill) return null
  try {
    const files = await readSkillTree(ctx.path('skills', record.skill.sha256))
    const main = files.get('SKILL.md')
    if (main && main.byteLength <= BUNDLE_SKILL_MAIN_MAX_BYTES && files.size === record.skill.files &&
      skillPackageSha256(files) === record.skill.sha256) return files
  } catch {
    // Reported below; the package guide stands in.
  }
  ctx.log.error('[CliTools] Bundle skill unavailable; using the package guide', { tool: id })
  return null
}

/** Whether `skills/<sha256>/` still holds exactly that skill. */
export async function hasSkillCopy(ctx: CliToolContext, skill: { sha256: string; files: number }): Promise<boolean> {
  const current = await readSkillTree(ctx.path('skills', skill.sha256)).catch(() => null)
  return !!current && current.size === skill.files && skillPackageSha256(current) === skill.sha256
}

/**
 * Keep a bundle's skill as `skills/<sha256>/`, written once per content
 * through staging and left read-only. An existing copy is re-checked and
 * replaced only when it no longer matches.
 */
export async function storeSkillFiles(ctx: CliToolContext, skill: NonNullable<VerifiedBundle['skill']>): Promise<void> {
  const target = ctx.path('skills', skill.sha256)
  if (existsSync(target)) {
    if (await hasSkillCopy(ctx, { sha256: skill.sha256, files: skill.files.size })) return
    await setTreeReadOnly(target, false, ctx.platform).catch(() => undefined)
    await fsp.rm(target, { recursive: true, force: true })
  }
  const staging = ctx.path('staging', `skill-${randomUUID()}`)
  try {
    for (const [path, bytes] of skill.files) {
      const file = join(staging, ...path.split('/'))
      await fsp.mkdir(dirname(file), { recursive: true })
      await fsp.writeFile(file, bytes, { flag: 'wx', mode: 0o644 })
    }
    await fsp.mkdir(ctx.path('skills'), { recursive: true })
    await fsp.rename(staging, target)
    await setTreeReadOnly(target, true, ctx.platform)
  } finally {
    if (existsSync(staging)) {
      await setTreeReadOnly(staging, false, ctx.platform).catch(() => undefined)
      await fsp.rm(staging, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

/** Delete stored skills no version record refers to. */
export async function pruneSkills(ctx: CliToolContext, state: CliToolState): Promise<void> {
  let names: string[]
  try {
    names = await fsp.readdir(ctx.path('skills'))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
    throw err
  }
  const referenced = new Set<string>()
  for (const tool of Object.values(state.tools)) {
    for (const record of Object.values(tool.versions)) if (record.skill) referenced.add(record.skill.sha256)
  }
  for (const name of names) {
    if (referenced.has(name)) continue
    const dir = ctx.path('skills', name)
    await setTreeReadOnly(dir, false, ctx.platform).catch(() => undefined)
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function describeSkill(ctx: CliToolContext, id: string, record: CliToolVersionRecord): Promise<CliToolSkillSummary> {
  let bundled: string | undefined
  if (record.skill) {
    const head = await readGuideHead(ctx.path('skills', record.skill.sha256, 'SKILL.md'))
    if (head) bundled = splitGuide(head.text).description
    else ctx.log.error('[CliTools] Bundle skill unreadable; using the package description', { tool: id })
  }
  const fromPackageGuide = record.skill?.source === 'package-guide'
  const packagePath = packageGuidePath(ctx, record)
  const head = packagePath && !bundled ? await readGuideHead(packagePath) : null
  if (packagePath && !bundled && !head) ctx.log.error('[CliTools] Package guide unreadable; using the manifest description', { tool: id })
  return {
    name: cliSkillName(record.commands[0]?.name ?? id, id),
    ...resolveSkillDescription({
      admin: fromPackageGuide ? undefined : bundled,
      package: fromPackageGuide ? bundled : head ? splitGuide(head.text).description : undefined,
      manifest: record.description,
      toolName: record.name ?? id,
    }),
  }
}

/**
 * The usage guide of a tool's current version as the management view shows
 * it: the bundle's SKILL.md, else the package guide, without frontmatter and
 * without the launcher paths the skill adds. Read up to the guide limit;
 * null when the version brings no guide.
 */
export async function readToolGuide(ctx: CliToolContext, state: CliToolState, id: string): Promise<{ text: string; truncated: boolean } | null> {
  const tool = state.tools[id]
  const record = tool?.current ? tool.versions[tool.current] : undefined
  if (!record) return null
  const path = record.skill ? ctx.path('skills', record.skill.sha256, 'SKILL.md') : packageGuidePath(ctx, record)
  if (!path) return null
  const [text, size] = await Promise.all([readGuide(path), fsp.stat(path).then(info => info.size, () => 0)])
  if (text === null) {
    ctx.log.error('[CliTools] Guide unreadable for the management view', { tool: id })
    return null
  }
  const body = splitGuide(text).body.trim()
  return body ? { text: body, truncated: size > GUIDE_MAX_BYTES } : null
}

/** Skill summaries for the management view, including disabled tools. */
export async function describeToolSkills(ctx: CliToolContext, state: CliToolState): Promise<Record<string, CliToolSkillSummary>> {
  const result: Record<string, CliToolSkillSummary> = {}
  for (const [id, tool] of Object.entries(state.tools)) {
    const record = tool.current ? tool.versions[tool.current] : undefined
    if (record?.commands.length) result[id] = await describeSkill(ctx, id, record)
  }
  return result
}
