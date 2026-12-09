import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { TextDecoder } from 'node:util'
import type { ProjectMcpIssue, ProjectMcpResult, ProjectMcpServer } from '../../shared/types/project-mcp'
import { isMcpCommandBlocked } from './security-policy'

const MAX_BYTES = 64 * 1024
const MAX_SERVERS = 24
const MAX_OPTIONS = 64
const FILE_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
const NAME = /^(?!.*__)[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}(?<!_)$/
const ENV_NAME = /^[a-zA-Z_][a-zA-Z_0-9]*$/
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9a-zA-Z-]+$/
const VARIABLE = /\$\{/

type ObjectRecord = Record<string, unknown>
export type ProjectMcpServers = Record<string, ProjectMcpServer>
export interface ProjectMcpSnapshot {
  servers: ProjectMcpServers
}

class ConfigIssue extends Error {
  constructor(readonly issue: ProjectMcpIssue) { super(issue) }
}

function object(value: unknown): ObjectRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ConfigIssue('invalid')
  return value as ObjectRecord
}

function keys(record: ObjectRecord, allowed: readonly string[]): void {
  if (Object.keys(record).some(key => !allowed.includes(key))) throw new ConfigIssue('invalid')
}

function text(value: unknown, optional = false): string {
  if (typeof value !== 'string' || value.length > 4096 || value.includes('\0') || VARIABLE.test(value) ||
      (!optional && (!value.trim() || /[\u0000-\u001f\u007f]/.test(value)))) throw new ConfigIssue('invalid')
  return value
}

function strings(value: unknown, pattern: RegExp, headers = false): Record<string, string> {
  const entries = Object.entries(object(value))
  if (entries.length > MAX_OPTIONS) throw new ConfigIssue('too-large')
  const names = new Set<string>()
  return Object.fromEntries(entries.map(([key, value]) => {
    const entry = text(value, true)
    const name = headers || process.platform === 'win32' ? key.toLowerCase() : key
    if (key.length > 128 || names.has(name) || !pattern.test(key) || (headers && /[\r\n]/.test(entry))) {
      throw new ConfigIssue('invalid')
    }
    names.add(name)
    return [key, entry]
  }))
}

function parseConfig(bytes: Buffer, project: string): ProjectMcpServers {
  const root = object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
  keys(root, ['mcpServers'])
  const entries = Object.entries(object(root.mcpServers))
  if (entries.length > MAX_SERVERS) throw new ConfigIssue('too-large')
  if (!entries.length) throw new ConfigIssue('invalid')
  const names = new Set<string>()
  return Object.fromEntries(entries.map(([name, input]): [string, ProjectMcpServer] => {
    const key = name.toLowerCase()
    if (!NAME.test(name) || Object.hasOwn(Object.prototype, name) || names.has(key)) throw new ConfigIssue('invalid')
    names.add(key)
    const server = object(input)
    if (server.type === 'http' || server.type === 'sse') {
      keys(server, ['type', 'url', 'headers'])
      const url = text(server.url)
      const parsed = new URL(url)
      if (!/^https?:\/\//i.test(url) || parsed.username || parsed.password || parsed.hash) throw new ConfigIssue('invalid')
      return [name, { type: server.type, url, ...(server.headers === undefined ? {} : { headers: strings(server.headers, HEADER_NAME, true) }) }]
    }
    keys(server, ['type', 'command', 'args', 'env'])
    if (server.type !== undefined && server.type !== 'stdio') throw new ConfigIssue('invalid')
    const command = text(server.command)
    if (isMcpCommandBlocked(command)) throw new ConfigIssue('blocked')
    if (server.args !== undefined && (!Array.isArray(server.args) || server.args.length > MAX_OPTIONS)) throw new ConfigIssue('invalid')
    return [name, {
      type: 'stdio', command, cwd: project,
      ...(server.args === undefined ? {} : { args: (server.args as unknown[]).map(arg => text(arg, true)) }),
      ...(server.env === undefined ? {} : { env: strings(server.env, ENV_NAME) }),
    }]
  }))
}

export async function readProjectMcp(workingDir: string): Promise<ProjectMcpResult<ProjectMcpSnapshot>> {
  try {
    const project = await realpath(workingDir)
    const path = join(project, '.mcp.json')
    const before = await lstat(path)
    if (!before.isFile() || before.nlink !== 1) throw new ConfigIssue('unreadable')
    if (before.size > MAX_BYTES) throw new ConfigIssue('too-large')
    const handle = await open(path, FILE_FLAGS)
    try {
      const same = (stat: typeof before) => stat.isFile() && stat.nlink === 1 && stat.dev === before.dev &&
        stat.ino === before.ino && stat.size === before.size && stat.mtimeMs === before.mtimeMs && stat.ctimeMs === before.ctimeMs
      if (!same(await handle.stat())) throw new ConfigIssue('changed')
      const bytes = Buffer.alloc(before.size + 1)
      let read = 0
      while (read < bytes.length) {
        const { bytesRead } = await handle.read(bytes, read, bytes.length - read, read)
        if (!bytesRead) break
        read += bytesRead
      }
      if (read !== before.size || !same(await lstat(path)) || (await realpath(workingDir)) !== project) throw new ConfigIssue('changed')
      const content = bytes.subarray(0, read)
      const servers = parseConfig(content, project)
      return { success: true, data: { servers } }
    } finally {
      await handle.close()
    }
  } catch (error) {
    const issue = error instanceof ConfigIssue ? error.issue : error instanceof SyntaxError || error instanceof TypeError ? 'invalid'
      : (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable'
    return { success: false, issue }
  }
}
