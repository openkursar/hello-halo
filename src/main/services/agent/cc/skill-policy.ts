import { homedir } from 'node:os'
import { join } from 'node:path'
import { existsSync, realpathSync } from 'node:fs'
import { readSkillMetadata } from '../../skills'
import { readReadySessionSkills } from '../skill-availability'
import { opensWithSlashCommand } from '../opening-context'
import type { CcOptions } from './options'
import { createPluginSources, FORK_REFUSAL } from './plugin-source'

const SESSION_COMMANDS = new Set(['help', 'clear', 'compact', 'cost', 'model', 'status', 'context', 'permissions', 'config', 'exit', 'quit', 'usage',
  'autocompact', 'color', 'effort', 'fast', 'heapdump', 'init', 'mcp', 'reload-skills', 'rename', 'recap', 'goal'])

/** Inspects advertised commands and selected skills; ordinary turns do no file reads. */
export function createNativeSkillPolicy(options: CcOptions) {
  const sessionCommands = new Set(SESSION_COMMANDS)
  const config = options.env?.CLAUDE_CONFIG_DIR ?? join(options.env?.HOME ?? options.env?.USERPROFILE ?? homedir(), '.claude')
  const plugins = createPluginSources(options, config)
  const initialNames = new Map<string, number>()
  const refusal = (name: unknown, requireKnown: boolean, catalog?: ReturnType<typeof readReadySessionSkills>, inspect?: ReturnType<typeof plugins.inspection>): string | null => {
    if (typeof name !== 'string' || !name || /[\\/\u0000-\u001f]/.test(name)) return 'The skill name cannot be resolved safely.'
    const parts = name.split(':')
    if (parts.some(part => !part || part === '.' || part === '..')) return 'The skill name cannot be resolved safely.'
    const leaf = parts.at(-1)!
    const paths = new Set<string>()
    if (parts.length === 1) {
      for (const skill of catalog ?? readReadySessionSkills(options) ?? []) {
        if (!skill.haloOnly && skill.name === name) paths.add(skill.source.path)
      }
    }
    const roots: string[] = []
    const sources: string[] = options.settingSources ?? ['user', 'project']
    if (sources.includes('user')) roots.push(config)
    if (sources.includes('project') && options.cwd) roots.push(join(options.cwd, '.claude'))
    for (const directory of options.additionalDirectories ?? []) roots.push(join(directory, '.claude'))
    for (const root of roots) {
      if (parts.length === 1) {
        paths.add(join(root, 'skills', leaf, 'SKILL.md'))
        paths.add(join(root, 'skills', `${leaf}.md`))
      }
      paths.add(join(root, 'commands', ...parts.slice(0, -1), `${leaf}.md`))
    }
    const declarations = initialNames.get(name) ?? 0
    const originals = declarations > 1 ? new Set<string>() : undefined
    let found = false
    for (const path of paths) {
      try {
        const metadata = readSkillMetadata(path)
        originals?.add(realpathSync(path))
        found = true
        if (metadata.error) return 'The skill header cannot be verified. Repair its metadata before running it.'
        if (metadata.executionContext === 'fork') return FORK_REFUSAL
      } catch {
        if (existsSync(path)) return 'The skill source could not be inspected. Restore access before using it.'
      }
    }
    if (parts.length > 1) {
      // Before init, identical names may also come from two ordinary command roots.
      if (found && originals && originals.size < declarations) return 'The source of each matching command could not be verified. Resolve the name conflict before retrying.'
      const reason = (inspect ?? plugins.inspection())(parts, found)
      if (reason && !inspect) {
        for (const [key, commands] of filteredCatalogs) {
          if (commands.includes(name)) filteredCatalogs.set(key, commands.filter(command => command !== name))
        }
      }
      if (reason !== undefined) return reason
      if (!found && !options.omitClaudePluginSkills && initialNames.has(name)) {
        return 'Claude Code has not reported the source of this command yet. Try asking the AI to use the skill by name in a regular message.'
      }
    }
    return !found && requireKnown ? 'This skill has no inspectable source in the session. Check that it is enabled and available here.' : null
  }
  const commandRefusal = (name: string | undefined, requireKnown: boolean, catalog?: ReturnType<typeof readReadySessionSkills>, inspect?: ReturnType<typeof plugins.inspection>): string | null => name === 'agents'
    ? 'Native agent management is unavailable. Use Halo team management.'
    : refusal(name, requireKnown && !sessionCommands.has(name ?? ''), catalog, inspect)
  // CC advertises the same catalog on every turn's init frame. The filter's file
  // checks are the costly part, so a repeated list reuses its computed answer;
  // a changed list (for example after reload-skills) recomputes.
  interface CatalogPass {
    catalog?: ReturnType<typeof readReadySessionSkills>
    reasons?: Map<string | undefined, string | null>
    inspect?: ReturnType<typeof plugins.inspection>
  }
  const filteredCatalogs = new Map<string, unknown[]>()
  const FILTERED_CATALOG_LIMIT = 4
  const cloneCommands = <T extends string | { name?: string; aliases?: string[] }>(commands: T[]): T[] =>
    commands.map(command => {
      if (typeof command === 'string') return command
      const value = command as { name?: string; aliases?: string[] }
      return ({ ...value, ...(value.aliases ? { aliases: [...value.aliases] } : {}) } as T)
    })
  return {
    filterCommands<T extends string | { name?: string; aliases?: string[] }>(commands: T[], key = JSON.stringify(commands), pass: CatalogPass = {}): T[] {
      const cached = filteredCatalogs.get(key)
      if (cached) return cloneCommands(cached as T[])
      const catalog = commands.length ? pass.catalog ??= readReadySessionSkills(options) ?? [] : []
      const reasons = pass.reasons ??= new Map<string | undefined, string | null>()
      const inspect = pass.inspect ??= plugins.inspection()
      const hidden = new Map<string, number>()
      const allowed = (name: string | undefined): boolean => {
        if (!reasons.has(name)) reasons.set(name, commandRefusal(name, true, catalog, inspect))
        const reason = reasons.get(name)
        if (!reason) return true
        hidden.set(reason, (hidden.get(reason) ?? 0) + 1)
        return false
      }
      const filtered = commands.filter(command => allowed(typeof command === 'string' ? command : command.name))
        .map(command => typeof command === 'string' || !command.aliases ? command
          : Object.assign({}, command, { aliases: command.aliases.filter(allowed) }))
      if (hidden.size) console.warn('[CC] Command catalog filtered by host execution policy:', Object.fromEntries(hidden))
      if (filteredCatalogs.size >= FILTERED_CATALOG_LIMIT) {
        const oldest = filteredCatalogs.keys().next().value
        if (oldest !== undefined) filteredCatalogs.delete(oldest)
      }
      filteredCatalogs.set(key, filtered)
      return cloneCommands(filtered)
    },
    filterInit(frame: Parameters<typeof plugins.update>[0]): void {
      initialNames.clear()
      const slashKey = JSON.stringify(frame.slash_commands)
      const skillKey = JSON.stringify(frame.skills)
      if (plugins.update(frame, slashKey, skillKey)) filteredCatalogs.clear()
      const pass: CatalogPass = {}
      if (Array.isArray(frame.slash_commands)) frame.slash_commands = this.filterCommands(frame.slash_commands, slashKey, pass)
      if (Array.isArray(frame.skills)) frame.skills = this.filterCommands(frame.skills, skillKey, pass)
    },
    setCommands(commands: Array<{ name?: string; aliases?: string[] }> | undefined): void {
      for (const command of commands ?? []) {
        if (command.name?.includes(':')) initialNames.set(command.name, (initialNames.get(command.name) ?? 0) + 1)
        if (command.name && SESSION_COMMANDS.has(command.name)) {
          for (const alias of command.aliases ?? []) if (!alias.includes(':')) sessionCommands.add(alias)
        }
      }
      // Session-command aliases feed the decision, so earlier answers may be stale.
      filteredCatalogs.clear()
    },
    hook: { matcher: 'Skill', hooks: [async (input: { tool_input?: { skill?: unknown } }) => {
      const reason = refusal(input.tool_input?.skill, true)
      if (!reason) return {}
      console.warn('[CC] Skill invocation refused by host execution policy:', reason)
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
    }] },
    checkInput(message: any): void {
      const content = typeof message === 'string' ? message : message?.message?.content ?? message?.content
      const text = typeof content === 'string' ? content : Array.isArray(content) ? content.find(block => block?.type === 'text')?.text : undefined
      const command = typeof text === 'string' ? /^\s*\/([^\s/]+)(?:\s|$)/.exec(text)?.[1] : undefined
      if (!command) return
      const reason = commandRefusal(command, opensWithSlashCommand(text))
      if (reason) {
        console.warn('[CC] Direct skill command refused by host execution policy:', reason)
        throw new Error(reason)
      }
    },
  }
}
