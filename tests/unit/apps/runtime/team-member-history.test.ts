import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { buildTeamSessionKey } from '../../../../src/shared/apps/im-keys'
import { openSessionWriter } from '../../../../src/main/apps/runtime/session-store'

const consumer = vi.hoisted(() => vi.fn())
vi.mock('../../../../src/main/services/agent/session-manager', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getConsumerHandle: consumer,
}))
vi.mock('../../../../src/main/apps/manager', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getAppManager: () => ({ getApp: () => ({ spaceId: 's1' }) }),
}))
vi.mock('../../../../src/main/services/space.service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getSpace: () => ({ path: spacePath }),
}))

const { deriveRunId, readTeamMemberHistory, readTeamMemberMessages } = await import('../../../../src/main/apps/runtime/app-chat')
const key = buildTeamSessionKey('app', 'team', 'epoch')
let spacePath: string
const read = (from?: number) => readTeamMemberHistory('app', 'team', 'epoch', from)

beforeEach(() => {
  spacePath = mkdtempSync(join(tmpdir(), 'team-member-history-'))
  consumer.mockReset().mockImplementation(id => id === key ? { isRunning: true, getActiveSessionState: () => ({}) } : null)
})
afterEach(() => rmSync(spacePath, { recursive: true, force: true }))

function writeHistory(epoch = 'epoch') {
  const writer = openSessionWriter(spacePath, 'app', deriveRunId(buildTeamSessionKey('app', 'team', epoch), 'app'))
  const assistant = (text: string) => writer.writeEvent({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } })
  writer.writeEvent({ type: 'system', subtype: 'init' })
  assistant('finished without usage')
  writer.writeEvent({ type: 'result', result: 'finished without usage' })
  writer.writeTrigger('question')
  writer.writeEvent({ type: 'system', subtype: 'init' })
  assistant('working')
  writer.writeEvent({ type: 'user', _isTrigger: true, _source: 'team-message', _metadata: { inputMode: 'live' }, message: { role: 'user', content: [{ type: 'text', text: 'report' }] } })
  return writer
}

describe('readTeamMemberHistory', () => {
  it('marks the open native turn across an arrival and serves the same rows from every cursor', () => {
    const writer = writeHistory()
    const rows = read()
    expect(rows.map(r => [r.seq, r.teamReplyPending])).toEqual([[1, undefined], [2, undefined], [3, true], [4, true]])
    expect(rows[0].tokenUsage).toBeUndefined()
    expect(readTeamMemberMessages('app', 'team', 'epoch').some(row => 'teamReplyPending' in row)).toBe(false)
    for (let from = 0; from <= rows.length; from++) expect(read(from)).toEqual(rows.slice(from))

    writer.writeEvent({ type: 'result', result: 'final', _contextUsage: { inputTokens: 37, outputTokens: 4 } })
    const settled = read(2)
    expect(settled[0]).toMatchObject({ seq: 3, tokenUsage: { inputTokens: 37, outputTokens: 4 } })
    expect(settled.every(row => !('teamReplyPending' in row))).toBe(true)
    expect(settled).toEqual(read().slice(2))
  })

  it('keeps unfinished records readable after retirement and never borrows another task’s live state', () => {
    writeHistory()
    writeHistory('old')
    expect(readTeamMemberHistory('app', 'team', 'old').every(row => !('teamReplyPending' in row))).toBe(true)
    for (const handle of [null, { isRunning: true, getActiveSessionState: () => null }, { isRunning: false, getActiveSessionState: () => ({}) }]) {
      consumer.mockReturnValue(handle)
      const rows = read(2)
      expect(rows).toHaveLength(2)
      expect(rows.every(row => !('teamReplyPending' in row))).toBe(true)
    }
  })
})
