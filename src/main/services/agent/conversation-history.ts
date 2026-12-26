import { app } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { opendir, unlink, rmdir } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { TurnSink } from './turn-sink'
import type { V2SDKSession } from './types'
import { hasInlineToolImages } from './tool-result-images'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const digest = /^[0-9a-f]{64}$/
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const ownerKey = (space: string, conversation: string) => hash(JSON.stringify([space, conversation]))
const userData = () => app.getPath('userData')
const config = () => join(userData(), 'claude-config')
const registry = () => join(userData(), 'conversation-history-v1')
const stat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false })

function directory(path: string, create = false): boolean {
  if (create && !stat(path)) mkdirSync(path, { mode: 0o700 })
  const info = stat(path)
  if (!info) return false
  if (!info.isDirectory()) throw new Error('Unsafe history directory')
  return true
}

function identity(path: string, folder = false): string {
  const info = stat(path)
  if (!info || (folder ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n)) throw new Error('Unexpected session storage')
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`
}

function journal(cwd: string, id: string) {
  const projects = join(config(), 'projects')
  const project = join(projects, cwd.replace(/[^a-zA-Z0-9]/g, '-'))
  if (!directory(config()) || !directory(projects) || !directory(project)) throw new Error('Missing session project')
  const path = join(project, id)
  const file = `${path}.jsonl`
  const media = join(path, 'media')
  const stamp = hash(JSON.stringify([id, cwd, identity(file), identity(path, true), identity(media, true)]))
  return { path, file, media, stamp }
}

function claim(id: string): string | undefined {
  if (!directory(userData()) || !directory(registry())) return
  const path = join(registry(), id)
  const info = stat(path)
  if (!info) return
  if (!info.isFile() || info.nlink !== 1n || info.size !== 129n) throw new Error('Invalid history registration')
  return readFileSync(path, 'utf8')
}

const fresh = new Map<string, symbol>()
const tokens = new WeakMap<V2SDKSession, symbol>()

export function forgetFreshHistory(session: V2SDKSession): void {
  const id = session.sessionId
  const token = tokens.get(session)
  if (token && id && fresh.get(id) === token) fresh.delete(id)
  tokens.delete(session)
}
const attached = new WeakSet<V2SDKSession>()
let cleanupDisabled = false

// A resume can revoke a permit but can never grant one, even before the first media write.
export function protectResumedHistory(sessionId: string, space: string, conversation: string, sameEngine: boolean): void {
  const id = sessionId.toLowerCase()
  if (!uuid.test(id)) return
  fresh.delete(id)
  try {
    const record = claim(id)
    if (record && (!sameEngine || !record.startsWith(`${ownerKey(space, conversation)}:`))) {
      unlinkSync(join(registry(), id))
      console.warn(`[Agent] Preserving shared native history session=${id}`)
    }
  } catch (error) {
    cleanupDisabled = true
    console.warn(`[Agent] Disabling native cleanup: ownership unavailable session=${id}`, error)
  }
}

export function noteHistoryAttachment(session: V2SDKSession): void {
  attached.add(session)
}

export function registerFreshHistory(sink: TurnSink, space: string, conversation: string, session: V2SDKSession, options: Record<string, any>): TurnSink {
  const cwd = options.cwd
  const id = session.sessionId
  if (!id || !uuid.test(id) || !uuid.test(conversation) || !cwd || !isAbsolute(cwd) || options.resume || options.continue ||
      options.sessionId || options.forkSession || options.persistSession === false || options.env?.CLAUDE_CONFIG_DIR !== config()) return sink
  const token = Symbol()
  fresh.set(id, token)
  tokens.set(session, token)
  let recorded = false
  const record = () => {
    if (fresh.get(id) !== token) return
    try {
      const owner = ownerKey(space, conversation)
      if (!directory(userData())) throw new Error('Missing profile')
      const { stamp } = journal(cwd, id)
      recorded = true
      forgetFreshHistory(session)
      directory(registry(), true)
      const entries = join(registry(), owner)
      directory(entries, true)
      writeFileSync(join(entries, id), '', { flag: 'wx', mode: 0o600 })
      writeFileSync(join(registry(), id), `${owner}:${stamp}`, { flag: 'wx', mode: 0o600 })
    } catch (error) {
      console.warn(`[Agent] Native history not registered conv=${conversation}`, error)
    }
  }
  return {
    ...sink,
    onRawMessage(message) {
      if (!recorded && hasInlineToolImages(message)) record()
      sink.onRawMessage?.(message)
    },
    onTurnComplete(result) {
      if (!recorded && attached.delete(session)) record()
      sink.onTurnComplete(result)
    },
    onConsumerStopped(partial) {
      forgetFreshHistory(session)
      sink.onConsumerStopped?.(partial)
    },
  }
}

let copying = 0
export async function whileCopyingHistory<T>(copy: () => Promise<T>): Promise<T> {
  copying++
  try { return await copy() } finally { copying-- }
}

async function removeMediaHistory(owner: string, id: string, cwd: string): Promise<void> {
  const permit = claim(id)
  if (!permit) return
  const { file, path, media, stamp } = journal(cwd, id)
  if (permit !== `${owner}:${stamp}`) throw new Error('Native journal or media moved or replaced')
  for await (const entry of await opendir(path)) {
    if (entry.name !== 'media' || !entry.isDirectory()) throw new Error('Session has additional data')
  }
  let count = 0
  for await (const entry of await opendir(media)) {
    if (!entry.isFile() || !digest.test(entry.name)) throw new Error('Unexpected media entry')
    count++
  }
  // Recheck after yielding, then detach both names before allowing a new resume or copy.
  if (!count || copying || cleanupDisabled || claim(id) !== permit || journal(cwd, id).stamp !== stamp) {
    throw new Error('Session storage empty, in use or changed')
  }
  const retired = join(registry(), `retired-${randomUUID()}`)
  renameSync(file, `${retired}.jsonl`)
  try { renameSync(media, retired) } catch (error) {
    renameSync(`${retired}.jsonl`, file)
    throw error
  }
  rmdirSync(path)
  unlinkSync(`${retired}.jsonl`)
  for await (const entry of await opendir(retired)) {
    if (!entry.isFile() || !digest.test(entry.name)) throw new Error('Unexpected retired media entry')
    await unlink(join(retired, entry.name))
  }
  await rmdir(retired)
}

export function hasConversationHistoryRegistration(space: string, conversation: string): boolean {
  if (!uuid.test(conversation) || cleanupDisabled) return false
  try {
    return directory(userData()) && directory(registry()) && directory(join(registry(), ownerKey(space, conversation)))
  } catch (error) {
    console.warn(`[Agent] Skipping native cleanup: ownership unavailable conv=${conversation}`, error)
    return false
  }
}

/** Only explicit deletion consumes permits; imported records and migrated copies have none. */
export async function removeConversationHistory(space: string, conversation: string, workingDir: () => string): Promise<void> {
  if (!uuid.test(conversation) || cleanupDisabled) return
  try {
    const owner = ownerKey(space, conversation)
    const entries = join(registry(), owner)
    if (!directory(userData()) || !directory(registry()) || !directory(entries)) return
    const cwd = workingDir()
    let retained = false
    for await (const entry of await opendir(entries)) {
      const id = entry.name
      if (!entry.isFile() || !uuid.test(id)) throw new Error('Invalid history index')
      try {
        await removeMediaHistory(owner, id, cwd)
        if (claim(id)?.startsWith(`${owner}:`)) unlinkSync(join(registry(), id))
        unlinkSync(join(entries, id))
      } catch (error) {
        retained = true
        console.warn(`[Agent] Native history cleanup incomplete conv=${conversation} session=${id}`, error)
      }
    }
    if (!retained) await rmdir(entries)
  } catch (error) {
    console.warn(`[Agent] Native history cleanup incomplete conv=${conversation}`, error)
  }
}
