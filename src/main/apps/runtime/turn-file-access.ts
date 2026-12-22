/**
 * Where a restricted turn's file tools may reach — an IM guest's, or one serving
 * a request from outside the owner's machine (a colleague's held to a saved
 * policy, a chat guest's reaching a team member). The owner's own digital humans
 * working for each other are not restricted at all.
 *
 * A capability policy only names tools; granting Read would otherwise grant the
 * whole computer. So every file tool call of such a turn is judged by path, in
 * the same terms whichever layer asks (the pre-tool hook, the per-call gate,
 * the file-send gate):
 *
 *   memory      the digital human's own memory (memory.md + topics) is readable
 *               and writable, the space's topics readable when offered —
 *               whether or not the policy grants file tools at all
 *   attached    files handed to this turn (what the guest sent) are readable
 *   skills      the folders of the skills granted to this turn are readable:
 *               a skill reads its own instructions and references as it runs
 *   workspace   a GRANTED tool reaches the workspace folder, never beyond it
 *   closed      the space's `.halo/` data folder — every conversation's record
 *               lives there — stays closed except for the memory above
 *   engine      a file tool never writes what an engine, or git that it runs,
 *               reads as settings, hooks or standing instructions
 *               (shared/engine-control-files)
 *   browser     the AI browser's local file arguments are judged as the file
 *               tools' are, and it opens web addresses only
 *
 * Paths are read the way the engines read them when they run the tool
 * (foundation/path-containment `resolveToolPath`: `~` expanded, no environment
 * variables), so what is judged is what runs.
 *
 * A granted search from the workspace root still recurses. Both engines are
 * kept out of `.halo/` there by read-deny rules ({@link closedFolderDenyRules}),
 * which each engine applies while it walks, so a closed file never enters a
 * result window. A search also runs at the physical path that was judged, and
 * whatever a rule could not name is removed from its output after the fact
 * ({@link filterSearchOutput}).
 */

import { existsSync, readdirSync } from 'fs'
import { basename, isAbsolute, join, normalize, relative, resolve, sep } from 'path'
import {
  canonicalPath,
  globSearchRoot,
  isCanonicalWithin,
  physicalPath,
  resolveToolPath,
} from '../../foundation/path-containment'
import { relocatedSkillFile } from '../../services/skills'
import { isEngineControlFileName, isEngineControlFolderName } from '../../../shared/engine-control-files'

import type { TurnFileAccess } from '../../../shared/apps/capability-policy'
export type { TurnFileAccess } from '../../../shared/apps/capability-policy'

export const READ_FILE_TOOLS: readonly string[] = ['Read', 'Glob', 'Grep']
export const WRITE_FILE_TOOLS: readonly string[] = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']
export const FILE_TOOLS: readonly string[] = [...READ_FILE_TOOLS, ...WRITE_FILE_TOOLS]

export type FileAccessDecision = { allow: true } | { allow: false; reason: string }

/** The AI browser's tools, as an engine names them (server `ai-browser`). */
const BROWSER_TOOL = 'mcp__ai-browser__'

/** The AI browser's local file arguments: a write for a saved page, a read for what goes into one. */
const BROWSER_FILE_ARGS: Readonly<Record<string, { key: string; reading: boolean }>> = {
  [`${BROWSER_TOOL}browser_snapshot`]: { key: 'filePath', reading: false },
  [`${BROWSER_TOOL}browser_screenshot`]: { key: 'filePath', reading: false },
  [`${BROWSER_TOOL}browser_upload_file`]: { key: 'filePath', reading: true },
  [`${BROWSER_TOOL}browser_run`]: { key: 'file', reading: true },
}

/** The AI browser's tools that open an address. */
const BROWSER_NAVIGATION_TOOLS: readonly string[] = [`${BROWSER_TOOL}browser_navigate`, `${BROWSER_TOOL}browser_tab`]

/** The AI browser's tools a strict turn judges here, by full tool name. */
export const BROWSER_GUARDED_TOOLS: readonly string[] = [...Object.keys(BROWSER_FILE_ARGS), ...BROWSER_NAVIGATION_TOOLS]

/**
 * Whether an engine reads this path as its own: a configuration folder, or a
 * folder or file by name — names count below a root only, never above it.
 */
function readByEngine(target: string, roots: string[], configDirs: string[]): boolean {
  if (withinAny(target, configDirs)) return true
  if (isEngineControlFileName(basename(target))) return true
  return roots.some(root => isCanonicalWithin(target, root) &&
    relative(root, target).split(sep).some(isEngineControlFolderName))
}

/** Canonical forms of an access's roots, computed once per access. */
interface Canonical {
  writable: string[]
  readable: string[]
  attached: Set<string>
  skills: string[]
  knowledge: string[]
  workspace: string[]
  closed: string[]
  engineConfig: string[]
}

const canonicalCache = new WeakMap<TurnFileAccess, Canonical>()

function canonicalOf(access: TurnFileAccess): Canonical {
  let c = canonicalCache.get(access)
  if (!c) {
    c = {
      writable: access.memoryWritable.map(canonicalPath),
      readable: [...access.memoryWritable, ...access.memoryReadable].map(canonicalPath),
      attached: new Set(access.attachedFiles.map(canonicalPath)),
      skills: (access.skillFolders ?? []).map(canonicalPath),
      knowledge: (access.knowledgeFolders ?? []).map(canonicalPath),
      workspace: access.workspaceRoots.map(canonicalPath),
      closed: access.closed.map(canonicalPath),
      engineConfig: (access.engineConfigDirs ?? []).map(canonicalPath),
    }
    canonicalCache.set(access, c)
  }
  return c
}

const withinAny = (target: string, roots: string[]) => roots.some(root => isCanonicalWithin(target, root))

/**
 * The paths a file tool call reaches: its path arguments, the folder a Glob
 * pattern reaches, and — for a search with no path — the working directory.
 */
export function fileToolTargets(toolName: string, input: Record<string, unknown>, cwd: string): string[] {
  const targets: string[] = []
  for (const key of ['file_path', 'notebook_path']) {
    const raw = input[key]
    if (typeof raw === 'string' && raw.length > 0) targets.push(resolveToolPath(raw, cwd))
  }
  if (toolName === 'Glob' || toolName === 'Grep') {
    const raw = input.path
    const base = typeof raw === 'string' && raw.length > 0 ? resolveToolPath(raw, cwd) : resolve(cwd)
    if (toolName === 'Glob' && typeof input.pattern === 'string') {
      // A relative pattern like `.halo/apps/**` reaches below its search root.
      targets.push(globSearchRoot(input.pattern, base))
    } else {
      targets.push(base)
    }
  }
  return targets
}

/**
 * Judge one file tool call, or one AI browser call that reaches a local file
 * or opens an address. null when there is nothing here to judge — the policy
 * decides as usual.
 *
 * @param granted - Whether the policy grants this tool by name
 */
export function decideFileAccess(
  access: TurnFileAccess,
  toolName: string,
  input: Record<string, unknown>,
  granted: boolean
): FileAccessDecision | null {
  if (BROWSER_NAVIGATION_TOOLS.includes(toolName)) return decideBrowserAddress(input)
  const browserArg = BROWSER_FILE_ARGS[toolName]
  if (browserArg) return decideBrowserFiles(access, toolName, input[browserArg.key], browserArg.reading)

  const reading = READ_FILE_TOOLS.includes(toolName)
  if (!reading && !WRITE_FILE_TOOLS.includes(toolName)) return null

  const targets = fileToolTargets(toolName, input, access.cwd)
  if (targets.length === 0) return { allow: false, reason: `"${toolName}" needs a path.` }
  return judgeTargets(access, toolName, targets, reading, granted)
}

/**
 * The browser's file arguments, judged as a file tool's. Its tools hand a path
 * to the filesystem as written, so only an absolute path without `..` is
 * judged as the very file it reaches. The browser's tools exist for a turn
 * only when its server was granted.
 */
function decideBrowserFiles(
  access: TurnFileAccess,
  toolName: string,
  raw: unknown,
  reading: boolean
): FileAccessDecision | null {
  const paths = (Array.isArray(raw) ? raw : [raw]).filter((p): p is string => typeof p === 'string' && p.length > 0)
  if (paths.length === 0) return null
  if (paths.some(p => !isAbsolute(p) || p.split(/[\\/]/).includes('..'))) {
    return {
      allow: false,
      reason: `"${toolName.slice(BROWSER_TOOL.length)}" needs a full path inside this workspace, without "..".`,
    }
  }
  const targets = paths.map(p => resolve(p))
  if (toolName === `${BROWSER_TOOL}browser_run`) {
    try { return judgeTargets(access, toolName, targets.map(p => relocatedSkillFile(p) ?? p), reading, true) }
    catch { return { allow: false, reason: 'The script location could not be verified.' } }
  }
  return judgeTargets(access, toolName, targets, reading, true)
}

/** Only a web page: a local address would show the computer's files through the page. */
function decideBrowserAddress(input: Record<string, unknown>): FileAccessDecision | null {
  if (input.action !== undefined && input.action !== 'new') return null
  const raw = input.url
  if (typeof raw !== 'string') return null
  let url: URL | null = null
  try {
    url = new URL(raw.trim())
  } catch {
    // Not an address at all; refused below like any other non-web address.
  }
  if (url && (url.protocol === 'http:' || url.protocol === 'https:' || url.href === 'about:blank')) {
    return { allow: true }
  }
  return {
    allow: false,
    reason: 'In this conversation the browser can only open web addresses (starting with http:// or https://).',
  }
}

function judgeTargets(
  access: TurnFileAccess,
  toolName: string,
  targets: string[],
  reading: boolean,
  granted: boolean
): FileAccessDecision {
  const c = canonicalOf(access)
  const memory = reading ? c.readable : c.writable

  for (const raw of targets) {
    const target = canonicalPath(raw)
    if (!reading && readByEngine(target, [...c.workspace, ...c.writable], c.engineConfig)) {
      return {
        allow: false,
        reason: "An engine's own settings and instructions (.claude, .agents, .codex, .git, CLAUDE.md, AGENTS.md, .mcp.json) cannot be changed here.",
      }
    }
    if (!reading && withinAny(target, c.knowledge)) {
      return { allow: false, reason: 'Shared knowledge documents are read-only.' }
    }
    if (withinAny(target, memory)) continue
    if (reading && c.attached.has(target)) continue
    if (reading && withinAny(target, c.skills) && !withinAny(target, c.closed)) continue
    if (reading && withinAny(target, c.knowledge) && !withinAny(target, c.closed)) continue
    if (!granted) {
      return {
        allow: false,
        reason: `"${toolName}" was not granted for this request, so here it works only on your memory files.`,
      }
    }
    if (!withinAny(target, c.workspace)) {
      return { allow: false, reason: 'Only files inside this workspace can be used here.' }
    }
    if (withinAny(target, c.closed)) {
      return {
        allow: false,
        reason: "The workspace's internal data folder is closed here, except for memory.",
      }
    }
  }
  return { allow: true }
}

/**
 * Why a file may not leave this turn (sent to a chat or a channel), or null
 * when it may. Only the closed folders matter here — the file-send gate
 * already holds its own roots — and memory stays sendable.
 */
export function fileExportRefusal(access: TurnFileAccess, realPath: string): string | null {
  const c = canonicalOf(access)
  const target = canonicalPath(realPath)
  if (!withinAny(target, c.closed)) return null
  if (withinAny(target, c.readable) || c.attached.has(target)) return null
  return "Files in the workspace's internal data folder cannot be sent from here."
}

/**
 * A search tool's `path` as the engine should run it: the very path the
 * boundary judged, links resolved. An engine runs a `path` as written and
 * prints every result under that spelling — `<ws>/./.halo/…`, or a link such
 * as `/Volumes/Macintosh HD/…` that reaches the workspace another way — which
 * no test against the workspace's own spelling would recognise. null when
 * nothing changes.
 */
export function searchPathRewrite(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string
): Record<string, unknown> | null {
  if (toolName !== 'Grep' && toolName !== 'Glob') return null
  const raw = input.path
  if (typeof raw !== 'string' || raw.length === 0) return null
  const physical = physicalPath(resolveToolPath(raw, cwd))
  return physical === raw ? null : { ...input, path: physical }
}

const GREP_DEFAULT_HEAD_LIMIT = 250
const GREP_MAX_CHARS = 50_000
const GLOB_MAX_RESULTS = 250

function guardedAttachmentFolders(access: TurnFileAccess): string[] {
  if (!access.attachedFiles.length) return []
  const attached = [...canonicalOf(access).attached]
  return access.hookGuarded.map(canonicalPath).filter(dir => attached.some(file => isCanonicalWithin(file, dir)))
}

const GLOB_MORE_NOTE = /^\.\.\. and \d+ more files \(showing first \d+ of \d+,/
const TRUNCATION_NOTE = /^\.\.\. \[output truncated at \d+ chars\./
const NO_MATCH = /^No (?:matches found for pattern|files matched pattern) /

// Only a final, separate note describes the page. An exact head_limit can also be the last page.
function grepPage(output: string) {
  const start = output.lastIndexOf('\n\n')
  if (start < 0) return { body: output }
  const note = output.slice(start + 2)
  const body = output.slice(0, start)
  if (/^\[Showing lines \d+-\d+ of (?:at least )?\d+ matching lines\.(?: Use offset=\d+ [^\n]*)?\]$/.test(note)) {
    return { body, more: note.includes('Use offset=') }
  }
  if (/^\[Next: offset=\d+\]$/.test(note)) return { body, more: true, compact: true }
  if (/^\[Line truncated(?:; offset=\d+ skips this line)?\.\]$/.test(note)) {
    return { body, preview: true, more: note.includes('offset=') }
  }
  return { body: output }
}

/**
 * A Grep or Glob result without the lines that name a closed path — the
 * backstop behind the engines' own read-deny rules, which keep a search from
 * ever opening a closed file (both engines honour {@link closedFolderDenyRules}).
 *
 * Removed lines go without a word, and a result left empty reads exactly as
 * the engine's own "no matches". The engine's paging note counts every line it
 * collected, so it is always replaced by one that depends only on what the
 * caller already knows. The window itself was filled before any removal, so a
 * search this filter had to clean can still differ from one that never met the
 * file; that is why it is only the backstop.
 *
 * Each line is judged by the path it starts with, in every spelling that can
 * name the same file: as printed, with the search `path` as written replaced
 * by its resolved form, with the search root's links resolved, and lexically
 * normalised.
 *
 * @returns null when the result stands as it is
 */
export function filterSearchOutput(
  access: TurnFileAccess,
  toolName: string,
  input: Record<string, unknown>,
  output: string,
  cwd: string = access.cwd
): string | null {
  if (toolName !== 'Grep' && toolName !== 'Glob') return null
  if (NO_MATCH.test(output)) return null
  const win = process.platform === 'win32'
  const fold = (p: string) => {
    const q = win ? p.replace(/\//g, '\\') : p
    return win || process.platform === 'darwin' ? q.toLowerCase() : q
  }
  // Both the path as written and as the filesystem resolves it: an engine prints
  // the former, and `/tmp` vs `/private/tmp` style links make them differ.
  const forms = (paths: string[]) => [...new Set(paths.flatMap(p => [fold(resolve(p)), canonicalPath(p)]))]
  const closed = forms(access.closed)
  const open = forms([...access.memoryWritable, ...access.memoryReadable, ...access.attachedFiles])
  const under = (line: string, root: string) => line === root || line.startsWith(root + sep)

  const rawPath = typeof input.path === 'string' && input.path.length > 0 ? input.path : null
  const searchRoot = rawPath ? resolveToolPath(rawPath, cwd) : resolve(cwd)
  const foldedRoot = fold(searchRoot)
  const physicalRoot = canonicalPath(searchRoot)
  // [printed, written, physical, normalised] — prefix substitutions first.
  const spellings = (line: string): string[] => {
    const printed = fold(line)
    let written = printed
    if (rawPath && line.startsWith(rawPath)) {
      const rest = line.slice(rawPath.length)
      written = fold(rest === '' || /^[\\/]/.test(rest) ? searchRoot + rest : searchRoot + sep + rest)
    }
    let physical = written
    if (written === foldedRoot || written.startsWith(foldedRoot + sep)) {
      physical = physicalRoot + written.slice(foldedRoot.length)
    }
    return [printed, written, physical, fold(normalize(written))]
  }
  const isClosed = (line: string) => {
    const names = spellings(line)
    if (!names.some(n => closed.some(root => under(n, root)))) return false
    // Open content stays, recognised only by the path the line starts with —
    // never by the normalised form, where `..` in the matched text could climb.
    return !names.slice(0, 3).some(n =>
      open.some(root => under(n, root) || n.startsWith(root + ':') || n.startsWith(root + '-'))
    )
  }

  const page = toolName === 'Grep' ? grepPage(output) : null
  if (page?.body === '[No results at this offset.]') return noMatches(toolName, input, cwd)
  let truncated = false
  const shown: string[] = []
  for (const line of (page?.body ?? output).split('\n')) {
    if (!page && GLOB_MORE_NOTE.test(line)) continue
    if (TRUNCATION_NOTE.test(line)) {
      truncated = true
      continue
    }
    shown.push(line)
  }
  if (!page) {
    while (shown.at(-1) === '') shown.pop()
  }

  // Empty rows and context separators consume offsets too. Remove orphaned separators
  // only when a closed path was actually dropped.
  const visible = shown.filter(line => !line.trim() || !isClosed(line.trim()))
  const lines = visible.length === shown.length ? shown : visible.filter((line, i) =>
    line !== '--' || (i > 0 && i < visible.length - 1 && visible[i - 1] !== '--')
  )
  if (!lines.length || (visible.length !== shown.length && !lines.some(line => line.trim() && line !== '--'))) {
    return noMatches(toolName, input, cwd)
  }

  let result = lines.join('\n')
  if (page) {
    const offset = typeof input.offset === 'number' && input.offset > 0 ? Math.trunc(input.offset) : 0
    // A full window may include hidden rows. A short one may have hit the
    // character cap. Neither the raw count nor the lookahead is public.
    if (guardedAttachmentFolders(access).some(dir => isCanonicalWithin(dir, physicalRoot))) {
      const limit = typeof input.head_limit === 'number' ? input.head_limit : GREP_DEFAULT_HEAD_LIMIT
      const full = limit > 0 && shown.length === limit
      const next = offset + (full ? limit : lines.length)
      const hint = `\n\n[Results may be incomplete. To check further, use offset=${next} or narrow the search.]`
      if (!page.preview && result.length + hint.length <= GREP_MAX_CHARS) return result + hint
      if (lines.length > 1) {
        const remaining = lines.slice(0, -1).join('\n')
        const note = `\n\n[Next: offset=${offset + lines.length - 1}]`
        if (remaining.length + note.length <= GREP_MAX_CHARS) return remaining + note
      }
      const note = `\n\n[Line truncated; offset=${offset + 1} skips this line.]`
      const prefix = lines[0].slice(0, GREP_MAX_CHARS - note.length).replace(/[\uD800-\uDBFF]$/, '')
      return prefix + note
    }
    const next = offset + lines.length
    if (page.preview) {
      result += page.more ? `\n\n[Line truncated; offset=${next} skips this line.]` : '\n\n[Line truncated.]'
    } else if (page.compact) {
      result += `\n\n[Next: offset=${next}]`
    } else if (page.more || truncated) {
      result += `\n\n[More matching lines may follow. Use offset=${next} to continue, ` +
        'or narrow the search with a more specific pattern, glob, type, or path.]'
    }
  } else {
    result += '\n'
    if (shown.length >= GLOB_MAX_RESULTS) {
      result += `\n... and possibly more files (showing the first ${GLOB_MAX_RESULTS}, sorted by most recent ` +
        'modification). Narrow the pattern or search a subdirectory to see the rest.\n'
    }
  }
  return result === output ? null : result
}

/** The engine's own words for a search that found nothing (Halo engine). */
function noMatches(toolName: string, input: Record<string, unknown>, cwd: string): string {
  const pattern = String(input.pattern ?? '')
  const raw = typeof input.path === 'string' && input.path ? input.path : null
  const root = raw ? (isAbsolute(raw) ? raw : resolve(cwd, raw)) : cwd
  if (toolName !== 'Grep') return `No files matched pattern "${pattern}" in ${root}`
  const filters = ['glob', 'type']
    .filter(name => typeof input[name] === 'string' && input[name] !== '')
    .map(name => `${name} "${input[name]}"`)
    .join(' and ')
  return filters
    ? `No matches found for pattern "${pattern}" in ${root} with ${filters}. Check the pattern syntax (ripgrep regex), broaden the pattern or the filters, or search a different path. A glob is matched against paths relative to the search path.`
    : `No matches found for pattern "${pattern}" in ${root}. Check the pattern syntax (ripgrep regex), broaden the pattern, or search a different path.`
}

/**
 * Read-deny rules, in the Claude engine's permission syntax, for everything
 * closed that is not on the way to open memory. Both engines leave denied
 * paths out of Grep and Glob while walking, so a search from the workspace
 * root does not recurse into conversation records.
 *
 * Folders are listed as they stand when the rules are built — every strict
 * turn builds them again, and a changed list rebuilds the session. The memory
 * system's own records are named whether or not they exist yet. Only folders
 * containing this turn's attachments need the per-file exception.
 */
export function closedFolderDenyRules(access: TurnFileAccess): string[] {
  const open = [...access.memoryWritable, ...access.memoryReadable].map(canonicalPath)
  const guarded = guardedAttachmentFolders(access)
  const rules = new Set<string>()

  const deny = (path: string, isDir: boolean) => rules.add(`Read(${ccAbsolute(path)}${isDir ? '/**' : ''})`)
  const leadsToOpen = (dir: string) => open.some(path => isCanonicalWithin(path, dir))

  const walk = (dir: string, depth: number): void => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(dir, entry.name)
      const target = canonicalPath(path)
      if (withinAny(target, open) || withinAny(target, guarded)) continue
      if (!leadsToOpen(target)) deny(path, entry.isDirectory())
      else if (entry.isDirectory() && depth < 8) walk(path, depth + 1)
    }
  }

  for (const root of access.closed) {
    if (!existsSync(root)) continue
    const target = canonicalPath(root)
    if (leadsToOpen(target) || guarded.some(dir => isCanonicalWithin(dir, target))) walk(root, 0)
    else deny(root, true)
  }
  for (const path of access.memorySystemPaths) {
    if (access.closed.some(root => isCanonicalWithin(canonicalPath(path), canonicalPath(root)))) {
      deny(path, !path.endsWith('.json'))
    }
  }
  return [...rules].sort()
}

/** An absolute path as that engine's rule syntax spells one: a leading `//`. */
function ccAbsolute(path: string): string {
  const abs = resolve(path)
  if (process.platform === 'win32') {
    const drive = abs.match(/^([A-Za-z]):[\\/](.*)$/)
    if (drive) return `//${drive[1].toLowerCase()}/${drive[2].replace(/\\/g, '/')}`
  }
  return `/${abs}`
}
