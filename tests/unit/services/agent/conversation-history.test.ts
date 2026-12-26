import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { forgetFreshHistory, hasConversationHistoryRegistration, noteHistoryAttachment, protectResumedHistory, registerFreshHistory, removeConversationHistory, whileCopyingHistory } from '../../../../src/main/services/agent/conversation-history'

let root: string
vi.mock('electron', () => ({ app: { getPath: () => root } }))
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'halo-history-test-')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

function fixture(options: Record<string, unknown> = {}, conversation = randomUUID()) {
  const id = randomUUID()
  const session = { sessionId: id, close: vi.fn(), send: vi.fn(), stream: vi.fn() }
  const cwd = join(root, 'project')
  const config = join(root, 'claude-config')
  const project = join(config, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
  const sidecar = join(project, id)
  const media = join(sidecar, 'media')
  const asset = join(media, 'a'.repeat(64))
  const file = `${sidecar}.jsonl`
  const sink = registerFreshHistory({ onTurnComplete: vi.fn() }, 'space', conversation, session, {
    cwd, env: { CLAUDE_CONFIG_DIR: config }, ...options,
  })
  mkdirSync(media, { recursive: true })
  writeFileSync(asset, 'fixture')
  writeFileSync(file, '{}\n')
  const record = () => sink.onRawMessage?.({ type: 'user', message: { content: [{ type: 'tool_result', content: [
    { type: 'image', source: { type: 'base64', data: 'YQ==', media_type: 'image/png' } },
  ] }] } })
  const remove = () => removeConversationHistory('space', conversation, () => cwd)
  return { id, session, conversation, cwd, sidecar, media, asset, file, record, remove, sink }
}

describe('private native media registrations', () => {
  it('keeps registration available after an attachment produced no journal media', async () => {
    const item = fixture()
    rmSync(item.sidecar, { recursive: true })
    noteHistoryAttachment(item.session)
    item.sink.onTurnComplete({} as never)
    expect(existsSync(join(root, 'conversation-history-v1'))).toBe(false)
    mkdirSync(item.media, { recursive: true })
    writeFileSync(item.asset, 'later tool media')
    item.record()
    await item.remove()
    expect(existsSync(item.asset)).toBe(false)
  })

  it('removes only registered media and its exact journal, independently of the current binding', async () => {
    const first = fixture()
    const second = fixture({}, first.conversation)
    const neighbor = fixture()
    first.sink.onTurnComplete({} as never)
    expect(existsSync(join(root, 'conversation-history-v1'))).toBe(false)
    expect(hasConversationHistoryRegistration('space', first.conversation)).toBe(false)
    first.record()
    expect(hasConversationHistoryRegistration('space', first.conversation)).toBe(true)
    expect(hasConversationHistoryRegistration('other', first.conversation)).toBe(false)
    noteHistoryAttachment(second.session)
    second.sink.onTurnComplete({} as never)
    neighbor.record()
    protectResumedHistory(first.id, 'space', first.conversation, true)
    await removeConversationHistory('wrong-space', first.conversation, () => first.cwd)
    expect(existsSync(first.asset)).toBe(true)
    await first.remove()
    for (const item of [first, second]) {
      expect(existsSync(item.file)).toBe(false)
      expect(existsSync(item.sidecar)).toBe(false)
    }
    expect(existsSync(neighbor.file)).toBe(true)
    expect(existsSync(neighbor.asset)).toBe(true)
  })

  it.each([{ resume: randomUUID() }, { forkSession: true }, { continue: true }, { sessionId: randomUUID() }, { env: { CLAUDE_CONFIG_DIR: '/external' } }])('never adopts an existing or external store %j', async options => {
    const item = fixture(options)
    item.record()
    await item.remove()
    expect(existsSync(item.asset)).toBe(true)
    expect(existsSync(item.file)).toBe(true)
  })

  it.each(['foreign', 'fork', 'early', 'copy', 'moved', 'symlink', 'journal', 'directory', 'extra', 'empty', 'unknown'])('preserves uncertain ownership: %s', async scenario => {
    const item = fixture()
    if (scenario === 'early') protectResumedHistory(item.id, 'space', randomUUID(), true)
    item.record()
    if (scenario === 'foreign') protectResumedHistory(item.id, 'space', randomUUID(), true)
    if (scenario === 'fork') protectResumedHistory(item.id, 'space', item.conversation, false)
    if (scenario === 'journal') {
      renameSync(item.file, `${item.file}.old`)
      writeFileSync(item.file, 'other')
    }
    if (scenario === 'directory' || scenario === 'symlink') {
      renameSync(item.media, `${item.media}.old`)
      if (scenario === 'symlink') symlinkSync(`${item.media}.old`, item.media, 'dir')
      else { mkdirSync(item.media); writeFileSync(item.asset, 'other') }
    }
    if (scenario === 'extra') mkdirSync(join(item.sidecar, 'subagents'))
    if (scenario === 'unknown') writeFileSync(join(item.media, 'notes'), 'unrelated')
    if (scenario === 'empty') rmSync(item.asset)
    if (scenario === 'copy') await whileCopyingHistory(item.remove)
    else if (scenario === 'moved') await removeConversationHistory('space', item.conversation, () => join(root, 'other'))
    else await item.remove()
    expect(existsSync(item.file)).toBe(true)
    expect(existsSync(item.media)).toBe(true)
    if (scenario !== 'empty') expect(existsSync(item.asset)).toBe(true)
  })

  it('rejects late media after retirement even if consumer settlement failed', async () => {
    const item = fixture()
    forgetFreshHistory(item.session)
    item.record()
    await item.remove()
    expect(existsSync(item.asset)).toBe(true)
    expect(existsSync(join(root, 'conversation-history-v1'))).toBe(false)
  })

  it('allows recovery when an index is damaged but does not delete', async () => {
    const item = fixture()
    item.record()
    writeFileSync(join(root, 'conversation-history-v1', item.id), 'invalid')
    expect(() => protectResumedHistory(item.id, 'space', item.conversation, true)).not.toThrow()
    await item.remove()
    expect(existsSync(item.asset)).toBe(true)
  })
})
