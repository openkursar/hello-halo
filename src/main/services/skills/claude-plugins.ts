import { constants } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { parseDocument } from 'yaml'
import { parseSkillMetadata } from './discovery'
import type { SkillMetadata } from './discovery'

const MAX_INDEX_BYTES = 512 * 1024
const MAX_FILE_BYTES = 128 * 1024
const MAX_TOTAL_BYTES = 4 * 1024 * 1024
const MAX_PLUGINS = 128
const MAX_ENTRIES = 2000
const MAX_SKILLS = 128
const MAX_SKILL_DEPTH = 5
const MAX_SCAN_MS = 3000
const SOURCE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/
const COMMAND_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/
const FRONTMATTER = /^\uFEFF?---[^\S\r\n]*\r?\n([\s\S]*?)\r?\n---[^\S\r\n]*(?:\r?\n|$)/

export interface ClaudePluginSkill extends SkillMetadata {
  plugin: string
  marketplace: string
  relativePath: string
  content: string
}

class ScanLimit extends Error {}

function missing(error: unknown): boolean {
  return ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid JSON object')
  return value as Record<string, unknown>
}

function inside(path: string, root: string): boolean {
  const part = relative(root, path)
  return !!part && part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part)
}

async function checkPath(root: string, path: string): Promise<void> {
  if (!inside(path, root)) throw new Error('path outside plugin directory')
  let cursor = root
  for (const part of relative(root, path).split(sep)) {
    cursor = join(cursor, part)
    const info = await lstat(cursor)
    if (info.isSymbolicLink()) throw new Error('symbolic link in plugin path')
  }
  if (await realpath(path) !== path) throw new Error('noncanonical plugin path')
}

async function readBounded(root: string, path: string, limit: number, count: (bytes: number) => void): Promise<string> {
  await checkPath(root, path)
  if (!(await lstat(path)).isFile()) throw new Error('not a regular file')
  const fd = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const info = await fd.stat()
    if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw new Error('unsafe file type or size')
    await checkPath(root, path)
    const current = await lstat(path)
    if (current.ino !== info.ino || current.dev !== info.dev) throw new Error('file changed while it was opened')
    count(info.size + 1)
    const bytes = Buffer.alloc(info.size + 1)
    let length = 0
    while (length < bytes.length) {
      const result = await fd.read(bytes, length, bytes.length - length, length)
      if (result.bytesRead === 0) break
      length += result.bytesRead
    }
    if (length !== info.size) throw new Error('file changed while it was read')
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length))
  } finally { await fd.close() }
}

/** Only user-scoped registry entries under the standard physical plugin roots are eligible. */
export async function scanClaudePluginSkills(home: string): Promise<{ skills: ClaudePluginSkill[]; partial: boolean }> {
  const skills: ClaudePluginSkill[] = []
  let partial = false
  let skipped = 0
  let inspected = 0
  let inspectedPlugins = 0
  let bytesRead = 0
  const start = performance.now()
  function checkBudget() {
    if (performance.now() - start > MAX_SCAN_MS || inspected >= MAX_ENTRIES || skills.length >= MAX_SKILLS) throw new ScanLimit('time or entry limit')
  }
  function count(bytes: number) {
    checkBudget()
    bytesRead += bytes
    if (bytesRead > MAX_TOTAL_BYTES) throw new ScanLimit('input byte limit')
  }
  const readJson = async (root: string, path: string, limit = MAX_INDEX_BYTES) => object(JSON.parse(await readBounded(root, path, limit, count)))
  const reject = (error: unknown) => {
    if (error instanceof ScanLimit) throw error
    skipped++
  }

  try {
    const physicalHome = await realpath(home)
    const config = join(physicalHome, '.claude')
    const pluginRoot = join(config, 'plugins')
    let enabled: Record<string, unknown>
    let installed: Record<string, unknown>
    try {
      enabled = object((await readJson(physicalHome, join(config, 'settings.json'))).enabledPlugins ?? {})
      if (!Object.values(enabled).includes(true)) return { skills, partial }
      const index = await readJson(physicalHome, join(pluginRoot, 'installed_plugins.json'))
      if (index.version !== 2) throw new Error('unsupported plugin registry version')
      installed = object(index.plugins)
    } catch (error) {
      if (missing(error)) return { skills, partial }
      throw error
    }
    const physicalHomePrefix = home.endsWith(sep) ? home : home + sep
    for (const [id, locations] of Object.entries(installed).sort(([a], [b]) => a.localeCompare(b))) {
      if (enabled[id] !== true) continue
      checkBudget()
      const parts = id.split('@')
      if (parts.length !== 2 || !parts.every(name => SOURCE_NAME.test(name)) || !Array.isArray(locations)) { skipped++; continue }
      const [plugin, marketplace] = parts
      const userLocations = locations.filter(value => value && typeof value === 'object' && value.scope === 'user')
      if (!userLocations.length) continue
      if (++inspectedPlugins > MAX_PLUGINS) throw new ScanLimit('plugin limit')
      if (userLocations.length !== 1 || typeof userLocations[0].installPath !== 'string') { skipped++; continue }
      const reported = userLocations[0].installPath
      if (!isAbsolute(reported)) { skipped++; continue }
      const root = reported.startsWith(physicalHomePrefix) ? resolve(physicalHome, reported.slice(physicalHomePrefix.length)) : resolve(reported)
      const cache = join(pluginRoot, 'cache', marketplace, plugin)
      const market = join(pluginRoot, 'marketplaces', marketplace, 'plugins', plugin)
      if (!inside(root, cache) && root !== market) { skipped++; continue }
      try {
        const manifest = await readJson(physicalHome, join(root, '.claude-plugin', 'plugin.json'), 32 * 1024)
        if (manifest.name !== plugin) throw new Error('installation and manifest disagree')
      } catch (error) { reject(error); continue }

      async function walk(dir: string, kind: 'skill' | 'command', depth: number) {
        checkBudget()
        let entries: Awaited<ReturnType<typeof opendir>>
        try {
          await checkPath(physicalHome, dir)
          entries = await opendir(dir)
        } catch (error) {
          if (!missing(error)) reject(error)
          return
        }
        for await (const entry of entries) {
          checkBudget()
          inspected++
          if (entry.name.startsWith('.')) continue
          if (entry.isSymbolicLink()) { skipped++; continue }
          const path = join(dir, entry.name)
          if (entry.isDirectory() && kind === 'skill') {
            if (depth < MAX_SKILL_DEPTH) await walk(path, kind, depth + 1)
            else skipped++
          } else if (entry.isFile() && (kind === 'skill' ? entry.name === 'SKILL.md' && depth > 0 : entry.name.endsWith('.md'))) {
            try {
              const content = await readBounded(physicalHome, path, MAX_FILE_BYTES, count)
              const fallback = kind === 'command' ? entry.name.slice(0, -3) : relative(root, dir).split(sep).at(-1)!
              const header = FRONTMATTER.exec(content)
              const metadata = parseSkillMetadata(content, fallback)
              if (metadata.error || content.includes('\0')) throw new Error('invalid Markdown')
              if (header) {
                const doc = parseDocument(header[1], { schema: 'failsafe', logLevel: 'silent' })
                const userInvocation = doc.get('user-invocable')
                const modelRestriction = doc.get('disable-model-invocation')
                if ((doc.has('user-invocable') && userInvocation !== 'true') ||
                    (doc.has('disable-model-invocation') && modelRestriction !== 'false') || doc.get('context') === 'fork') {
                  throw new Error('unsupported Claude Code invocation settings')
                }
              }
              const name = kind === 'command' ? fallback : metadata.name
              if (!COMMAND_NAME.test(name) || name.endsWith('.md')) throw new Error('invalid command name')
              const body = content.slice(header?.[0].length ?? 0)
              if (!body.trim() || /^\uFEFF?---[^\S\r\n]*\r?\n/.test(body) || /!`|\$\{CLAUDE_PLUGIN_ROOT\}|\$CLAUDE_PLUGIN_ROOT\b|(^|\s)@(?:\.{0,2}\/|[\w.-]+\.[a-z]{1,8}\b)|\]\(\s*(?![a-z][a-z0-9+.-]*:|#)[^\s)]/im.test(body)) {
                throw new Error('instructions require unsupported Claude Code substitutions')
              }
              skills.push({ name: `${plugin}:${name}`, description: metadata.description, argumentHint: metadata.argumentHint,
                whenToUse: metadata.whenToUse, plugin, marketplace, relativePath: relative(root, path), content: body })
            } catch (error) { reject(error) }
          }
        }
      }
      await walk(join(root, 'skills'), 'skill', 0)
      await walk(join(root, 'commands'), 'command', 0)
    }
  } catch (error) {
    partial = true
    console.warn('[Skills] Claude Code plugin scan stopped', { reason: error instanceof ScanLimit ? error.message : (error as NodeJS.ErrnoException).code ?? 'invalid or unreadable plugin data', inspected, bytesRead })
  }
  if (skipped) console.warn('[Skills] Claude Code plugin entries were excluded: invalid, unreadable, outside scope or unsupported', { skipped })
  return { skills, partial: partial || skipped > 0 }
}
