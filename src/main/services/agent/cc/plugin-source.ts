import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { isMap, parseDocument } from 'yaml'
import { parseSkillMetadata } from '../../skills'
import type { CcOptions } from './options'

interface Plugin { name: string; path: string; source?: string }
interface Init { plugins?: Plugin[]; slash_commands?: string[]; skills?: string[] }

export const FORK_REFUSAL = 'This skill requests native fork execution, which Halo does not run. Its owner must remove context: fork before using it here. Creating a collaborator does not change that requirement.'
const UNVERIFIED = 'The enabled plugin and its original skill could not be verified in this session.'
const AMBIGUOUS = 'More than one source could provide this command.'

function readFile(path: string, limit: number, root?: string): string | undefined {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return undefined
  if (!info.isFile() || info.size > limit) throw new Error(UNVERIFIED)
  if (root && relative(realpathSync(root), realpathSync(path)) !== relative(root, path)) throw new Error(UNVERIFIED)
  return readFileSync(path, 'utf8')
}

function readJson(path: string, root?: string) {
  const text = readFile(path, 512 * 1024, root)
  if (text === undefined) return {}
  const value = JSON.parse(text)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(UNVERIFIED)
  return value
}

function manifest(root: string) {
  return readJson(join(root, '.claude-plugin', 'plugin.json'), root)
}

/** A registry update does not change the version already loaded by this process. */
export function createPluginSources(options: CcOptions, config: string) {
  const sources: string[] = options.settingSources ?? ['user', 'project', 'local']
  const local: Plugin[] = (options.plugins ?? []).filter((p: { type: string }) => p.type === 'local')
  const loaded = new Map<string, Plugin | null>()
  const advertised = new Set<string>()
  let previous: Plugin[] | undefined
  let slashKey: string | undefined
  let skillKey: string | undefined

  function update({ plugins, slash_commands, skills }: Init, slash: string | undefined, skill: string | undefined): boolean {
    const current = Array.isArray(plugins) ? plugins : []
    if (!current.length && !local.length && !loaded.size) return false
    const changed = previous?.length !== current.length || current.some((plugin, index) => {
      const last = previous?.[index]
      return plugin?.name !== last?.name || plugin?.path !== last?.path || plugin?.source !== last?.source
    })
    if (changed) {
      loaded.clear()
      previous = current.map(plugin => {
        const entry = { name: plugin?.name, path: plugin?.path, source: plugin?.source }
        if (typeof entry.name === 'string') loaded.set(entry.name, loaded.has(entry.name) ? null : entry)
        return entry
      })
    }
    if (slash === slashKey && skill === skillKey) return changed
    slashKey = slash
    skillKey = skill
    advertised.clear()
    for (const list of [slash_commands, skills]) {
      if (Array.isArray(list)) for (const name of list) if (typeof name === 'string' && name.includes(':')) advertised.add(name)
    }
    return changed
  }

  function enabledPlugins() {
    const enabled: Record<string, unknown> = Object.create(null)
    if (sources.includes('user')) Object.assign(enabled, readJson(join(config, 'settings.json')).enabledPlugins)
    if (options.cwd) {
      const project = join(options.cwd, '.claude')
      if (sources.includes('project')) Object.assign(enabled, readJson(join(project, 'settings.json')).enabledPlugins)
      if (sources.includes('local')) Object.assign(enabled, readJson(join(project, 'settings.local.json')).enabledPlugins)
    }
    return enabled
  }

  // Share settings and manifests only within one catalog pass, never across invocations.
  function inspection() {
    let enabled: Record<string, unknown> | undefined
    type Root = { path: string; source?: string } | null | undefined
    const roots = new Map<string, Root>()
    function findRoot(namespace: string): Root {
      const plugin = loaded.get(namespace)
      if (plugin === null) return null
      const explicit = local.filter(entry => manifest(entry.path).name === namespace)
      if (explicit.length) {
        if (explicit.length !== 1 || (plugin && resolve(plugin.path) !== resolve(explicit[0].path))) return null
        const info = manifest(explicit[0].path)
        return info.skills || info.commands ? null : { path: explicit[0].path }
      }
      if (!plugin) return undefined
      const [name, market, extra] = plugin.source?.split('@') ?? []
      if (name !== namespace || !market || extra !== undefined || !/^[\w.-]+$/.test(market) || market === '.' || market === '..' || !isAbsolute(plugin.path)) return null
      const cache = join(config, 'plugins', 'cache', market, name)
      const marketplace = join(config, 'plugins', 'marketplaces', market)
      const root = resolve(plugin.path)
      if (dirname(root) !== cache && root !== join(marketplace, 'plugins', name) && root !== join(marketplace, name)) return null
      if (relative(realpathSync(config), realpathSync(root)) !== relative(config, root)) return null
      const info = manifest(root)
      if (info.name !== name || info.skills || info.commands) return null
      return { path: root, source: plugin.source }
    }
    return (parts: string[], nested: boolean): string | null | undefined => {
      const [namespace, ...rest] = parts
      try {
        if (!roots.has(namespace)) roots.set(namespace, findRoot(namespace))
        const match = roots.get(namespace)
        if (match === undefined) return undefined
        if (!match) return UNVERIFIED
        const { path: root, source } = match
        const paths = [join(root, 'skills', ...rest, 'SKILL.md'), join(root, 'commands', ...rest) + '.md']
        if (nested) return paths.some(path => lstatSync(path, { throwIfNoEntry: false })) ? AMBIGUOUS : null
        if (options.omitClaudePluginSkills || (previous && !advertised.has(parts.join(':')))) return UNVERIFIED
        if (source) {
          enabled ??= enabledPlugins()
          if (enabled[source] !== true) return UNVERIFIED
        }
        let found = false
        for (const path of paths) {
          const content = readFile(path, 128 * 1024, root)
          if (content === undefined) continue
          if (found) return AMBIGUOUS
          found = true
          const metadata = parseSkillMetadata(content, rest.at(-1)!)
          if (metadata.executionContext === 'fork') return FORK_REFUSAL
          const header = /^\uFEFF?---[^\S\r\n]*\r?\n([\s\S]*?)\r?\n---[^\S\r\n]*(?:\r?\n|$)/.exec(content)
          if (metadata.error || !content.slice(header?.[0].length ?? 0).trim() || /\0|!`|^\s*!\s*```/m.test(content)) return UNVERIFIED
          if (header) {
            const doc = parseDocument(header[1], { schema: 'failsafe', logLevel: 'silent' })
            if (doc.errors.length || !isMap(doc.contents) || doc.has('hooks') || doc.has('agent')) return UNVERIFIED
            if (doc.has('context') && doc.get('context') !== 'inline') return UNVERIFIED
          }
        }
        return found ? null : UNVERIFIED
      } catch {
        return UNVERIFIED
      }
    }
  }
  return { update, inspection }
}
