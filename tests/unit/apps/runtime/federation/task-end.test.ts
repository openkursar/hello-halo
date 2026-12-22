import { expect, it, vi } from 'vitest'
import { createTaskEndRequests } from '../../../../../src/main/apps/runtime/federation/task-end'
import { isM2Frame, type TaskEndRequest } from '../../../../../src/main/apps/runtime/federation/protocol-m2'

it('checks a lost receipt without sending another end request even if the host ignores checks', async () => {
  vi.useFakeTimers()
  try {
    const link = createTaskEndRequests()
    const sent: TaskEndRequest[] = []
    const request = (end?: number) => link.request('office', 'task', 'host', 'starter', frame => sent.push(frame), end)
    const lost = expect(request()).rejects.toThrow('timeout')
    await vi.advanceTimersByTimeAsync(10_000)
    await lost
    const ignored = expect(request(123)).rejects.toThrow('timeout')
    await vi.advanceTimersByTimeAsync(10_000)
    await ignored
    const retry = request(123)
    expect(sent.map(frame => frame.kind)).toEqual(['task-end-request', 'task-end-check', 'task-end-check'])
    expect(sent[2]).toMatchObject({ expectedEnd: 123 })
    expect(isM2Frame(sent[2])).toBe(true)
    const receipt = { kind: 'task-end-response' as const, officeId: 'office', fromNode: 'host', epochId: 'task', fid: 'response', ok: true, reFid: sent[2].fid }
    link.receive('office', 'other', { ...receipt, ok: false })
    link.receive('office', 'host', { ...receipt, reFid: sent[0].fid, ok: false })
    link.receive('office', 'host', receipt)
    await expect(retry).resolves.toBeUndefined()
  } finally {
    vi.useRealTimers()
  }
})
