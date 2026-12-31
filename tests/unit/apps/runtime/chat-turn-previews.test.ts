import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { appendFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { createDatabaseManager } from '../../../../src/main/platform/store/database-manager'
import { migrations as managerMigrations } from '../../../../src/main/apps/manager/migrations'
import { migrations } from '../../../../src/main/apps/runtime/migrations'
import { ActivityStore } from '../../../../src/main/apps/runtime/store'
import { ImSessionRegistry, setImSessionRegistry } from '../../../../src/main/apps/runtime/im-session-registry'
import { openSessionWriter, resolveTranscriptPath } from '../../../../src/main/apps/runtime/session-store'
import { appChatRunId } from '../../../../src/main/apps/runtime/execution-environment'
import { readChatTurnPreviews } from '../../../../src/main/apps/runtime/chat-turn-previews'
import { buildLocalSessionKey, getAppChatConversationId } from '../../../../src/shared/apps/im-keys'

const fixture = vi.hoisted(() => ({ path: '', status: 'active', hidden: false }))
vi.mock('../../../../src/main/apps/manager', () => ({ getAppManager: () => ({
  getApp: () => ({ spaceId: 'space', status: fixture.status, spec: { type: 'automation' } }),
  assertAppDataAvailable: vi.fn(),
}) }))
vi.mock('../../../../src/main/apps/team', () => ({ getTeamStore: () => ({
  listDirectoryMembershipsByAppIds: () => fixture.hidden ? [{ appId: 'person', ephemeral: true }] : [],
}) }))
vi.mock('../../../../src/main/services/space.service', () => ({ getRegisteredSpaceLocation: () => ({ path: fixture.path }) }))
vi.mock('../../../../src/main/services/agent', () => ({}))
vi.mock('../../../../src/main/apps/runtime/reminders', () => ({ getConversationReminders: () => null }))
vi.mock('../../../../src/main/apps/runtime/pending-relays', () => ({ getPendingRelayStore: () => ({ clearForChat: vi.fn() }) }))
vi.mock('../../../../src/main/apps/runtime/atomic-file-writer', () => ({ AtomicFileWriter: class { write() {} } }))

const appId = 'person'
const main = getAppChatConversationId(appId)
const local = buildLocalSessionKey(appId, 'second')
const keyOf = (id: string) => createHash('sha256').update(id).digest('hex')
const target = (id: string, replyId: string) => ({ appId, conversationKey: keyOf(id), replyId })
const init = { type: 'system', subtype: 'init' }
const reply = (id: string) => ({ type: 'assistant', _replyId: id, message: { content: [{ type: 'text', text: 'Answer' }] } })
const end = { type: 'result' }
let database: ReturnType<typeof createDatabaseManager>
let store: ActivityStore
let registry: ImSessionRegistry

beforeEach(() => {
  fixture.path = mkdtempSync(join(tmpdir(), 'halo-chat-preview-'))
  fixture.status = 'active'
  fixture.hidden = false
  database = createDatabaseManager(':memory:')
  const db = database.getAppDatabase()
  database.runMigrations(db, 'app_manager', managerMigrations)
  database.runMigrations(db, 'app_runtime', migrations)
  db.prepare(`INSERT INTO installed_apps(id, spec_id, space_id, spec_json, installed_at) VALUES ('person', 'person', 'space', '{"type":"automation"}', 1)`).run()
  store = new ActivityStore(db)
  const file = join(fixture.path, 'sessions.json')
  writeFileSync(file, '[]')
  registry = new ImSessionRegistry(file)
  setImSessionRegistry(registry)
})

afterEach(() => {
  vi.restoreAllMocks()
  database.closeAll()
  rmSync(fixture.path, { recursive: true, force: true })
})

function session(id: string) {
  store.pinSessionEnvironment(id, appId, { spaceId: 'space', spacePath: fixture.path, workDir: fixture.path, memoryDir: fixture.path })
  if (id === main) registry.register(appId, 'native', 'default', 'direct', '')
  if (id === local) registry.register(appId, 'local', 'second', 'direct', '')
  return openSessionWriter(fixture.path, appId, appChatRunId(id, appId))
}

describe('digital-human usage previews', () => {
  it('resolves each conversation once and keeps the first personal trigger, not an addition or a tool result', async () => {
    const writer = session(main)
    writer.writeTrigger('workspace moved', undefined, undefined, { source: 'workspace-notice' })
    writer.writeTrigger('interrupted before the first frame')
    const first = writer.writeTrigger('first')!
    writer.writeTrigger('same batch')
    writer.writeEvent(init)
    writer.writeTrigger('extra')
    writer.writeEvent({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'private' }] } })
    writer.writeEvent({ ...reply('a'), _personalInputId: first.inputId })
    writer.writeEvent(end)
    writer.writeTrigger('next')
    writer.writeEvent(init)
    writer.writeEvent({ type: 'turn_snapshot', _replyId: 'b' })
    const other = session(local)
    other.writeTrigger('x'.repeat(255) + '🌍')
    other.writeEvent(init)
    other.writeEvent(reply('c'))
    const lookup = vi.spyOn(store, 'getSessionEnvironment')
    const found = await readChatTurnPreviews(store, [target(main, 'b'), target(main, 'a'), target(main, 'missing'), target(local, 'c')], keyOf)
    expect(found).toEqual(new Map([['a', 'first'], ['b', 'next'], ['c', 'x'.repeat(255)]]))
    expect(lookup).toHaveBeenCalledTimes(2)
  })

  it('withholds ambiguous legacy turns and unverified remote inputs without losing linked personal replies', async () => {
    const writer = session(main)
    writer.writeTrigger('interrupted')
    writer.writeTrigger('new request')
    writer.writeEvent(init)
    writer.writeEvent(reply('ambiguous'))
    writer.writeEvent(end)
    writer.writeTrigger('legacy remote')
    writer.writeEvent(init)
    writer.writeEvent(reply('remote'))
    writer.writeEvent(end)
    writer.writeTrigger('assistant API')
    writer.writeEvent(init)
    writer.writeEvent({ ...reply('api'), _personalInputId: null })
    writer.writeEvent({ ...end, _replyId: 'api' })
    writer.writeTrigger('not the linked input')
    writer.writeEvent(init)
    writer.writeEvent({ ...reply('missing'), _personalInputId: 'absent' })
    writer.writeEvent(end)
    const personal = writer.writeTrigger('from phone')!
    writer.writeEvent(init)
    writer.writeEvent({ ...reply('phone'), _personalInputId: personal.inputId })
    const found = await readChatTurnPreviews(store, [
      target(main, 'ambiguous'), target(main, 'api'), target(main, 'missing'),
      ...['remote', 'phone'].map(id => ({ ...target(main, id), requirePersonalSource: true })),
    ], keyOf)
    expect(found).toEqual(new Map([['phone', 'from phone']]))
  })

  it('does not infer an opener from internal traffic, a missing init, or the preceding reply', async () => {
    const writer = session(main)
    const ids = ['cross-conversation', 'injection', 'reminder', 'team-message'] as const
    for (const source of ids) {
      writer.writeTrigger('internal', undefined, undefined, { source })
      writer.writeEvent(init)
      writer.writeEvent(reply(source))
      writer.writeEvent(end)
    }
    writer.writeTrigger('no boundary')
    writer.writeEvent(reply('orphan'))
    writer.writeEvent(end)
    writer.writeEvent(init)
    writer.writeTrigger('not the opener')
    writer.writeEvent(reply('autonomous'))
    expect(await readChatTurnPreviews(store, [...ids, 'orphan', 'autonomous'].map(id => target(main, id)), keyOf)).toEqual(new Map())
  })

  it('ignores retained files for removed, cleared, hidden or uninstalled conversations even during a read', async () => {
    const writer = session(local)
    writer.writeTrigger('private')
    writer.writeEvent(init)
    writer.writeEvent(reply('a'))
    const read = () => readChatTurnPreviews(store, [target(local, 'a')], keyOf)
    fixture.hidden = true
    expect(await read()).toEqual(new Map())
    fixture.hidden = false
    fixture.status = 'uninstalled'
    expect(await read()).toEqual(new Map())
    fixture.status = 'active'
    const pending = read()
    registry.resetActivity(appId, 'local', 'second')
    registry.register(appId, 'local', 'second', 'direct', '')
    expect(await pending).toEqual(new Map())
    registry.removeSession(appId, 'local', 'second')
    expect(await read()).toEqual(new Map())
  })

  it('does not cross a damaged boundary or print the record, and resumes at a complete turn', async () => {
    const writer = session(main)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    writer.writeTrigger('before damage')
    appendFileSync(resolveTranscriptPath(fixture.path, appId, 'chat')!, '{"private content"\n')
    writer.writeEvent(init)
    writer.writeEvent(reply('unknown'))
    writer.writeEvent(end)
    writer.writeTrigger('recovered')
    writer.writeEvent(init)
    writer.writeEvent(reply('known'))
    const found = await readChatTurnPreviews(store, [target(main, 'unknown'), target(main, 'known')], keyOf)
    expect(found).toEqual(new Map([['known', 'recovered']]))
    expect(warn).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private content')
  })

  it('does not recover old or partial records or write an index, and never searches other channel histories', async () => {
    const writer = session(main)
    writer.writeTrigger('old')
    writer.writeEvent(init)
    writer.writeEvent(reply('old'))
    writer.writeEvent({ type: 'user', message: { content: 'x'.repeat(200_000) } })
    writer.writeTrigger('mid-turn')
    writer.writeEvent(reply('cut'))
    writer.writeEvent(end)
    writer.writeTrigger('recent')
    writer.writeEvent(init)
    writer.writeEvent(reply('ok'))
    writer.writeEvent(end)
    writer.writeTrigger('unfinished')
    writer.writeEvent(init)
    appendFileSync(resolveTranscriptPath(fixture.path, appId, 'chat')!, JSON.stringify(reply('unfinished')))
    const hidden = ['http:direct:abc', 'wecom-bot:direct:abc', 'team:one:two'].map(key => `${main}:${key}`)
    for (const id of hidden) session(id)
    const lookup = vi.spyOn(store, 'getSessionEnvironment')
    const found = await readChatTurnPreviews(store, [
      ...['old', 'cut', 'ok', 'unfinished'].map(id => target(main, id)), ...hidden.map(id => target(id, 'other')),
    ], keyOf)
    expect(found).toEqual(new Map([['ok', 'recent']]))
    expect(lookup.mock.calls).toEqual([[main]])
    expect(readdirSync(join(fixture.path, '.halo', 'apps', appId, 'runs'))).toEqual(['chat.jsonl'])
  })
})
