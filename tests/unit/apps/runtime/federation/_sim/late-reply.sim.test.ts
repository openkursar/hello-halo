import { expect, it, vi } from 'vitest'
import { makeLocationAwareSessionDeps } from '../../../../../../src/main/apps/runtime/federation/session-deps'
import type { OrchestrationSessionDeps } from '../../../../../../src/main/apps/runtime/team'
import { buildTrafficCluster, SIM_EPOCH, SIM_OFFICE } from './traffic-cluster'

it('a long reply returns to the originating joiner after the authority’s provisional wait over both durable hops', async () => {
  vi.useFakeTimers()
  let finish!: (reply: { finalMessage: string }) => void
  const runMember = vi.fn(() => new Promise<{ finalMessage: string }>(resolve => { finish = resolve }))
  const office = buildTrafficCluster(2, { runMember })
  try {
    const [sender, owner] = office.joiners
    for (const node of [office.host, sender, owner]) if (!node.team.getEpochById(SIM_EPOCH)) {
      node.team.insertEpoch({ id: SIM_EPOCH, teamId: SIM_OFFICE, startedAt: Date.now(), endedAt: null, endReason: null, summary: null, lifecycle: 'conversation' })
    }
    const transport = makeLocationAwareSessionDeps({ local: {} as OrchestrationSessionDeps, selfNodeId: sender.id,
      resolveOwnerNode: () => owner.id, getRemoteSpaceId: () => 'remote', sendStop: async () => false,
      registerTurnComplete: sender.manager.registerTurnComplete, sendWake: sender.manager.sendWakeToMember })
    const onCompletion = vi.fn(), onReceiptWait = vi.fn(), onLateReceipt = vi.fn()
    const correlationId = 'first-joiner-request'
    expect(transport.deliverRemoteMessage!({ appId: owner.appId, spaceId: 'remote', message: 'First assignment', conversationId: office.sessionKey(owner.appId),
      teamContext: { teamId: SIM_OFFICE, epochId: SIM_EPOCH, fromAppId: sender.appId, kind: 'message', wait: false, correlationId }, onCompletion, onReceiptWait, onLateReceipt })).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(runMember.mock.calls).toEqual([[owner.appId]])
    await vi.advanceTimersByTimeAsync(10 * 60000 + 1)
    expect(onReceiptWait.mock.calls).toEqual([[600000]])
    expect(onCompletion).not.toHaveBeenCalled()
    expect(onLateReceipt).not.toHaveBeenCalled()
    finish({ finalMessage: 'The original assignment is complete.' })
    await vi.advanceTimersByTimeAsync(1)
    expect(onLateReceipt.mock.calls).toEqual([[{ kind: 'result', content: 'The original assignment is complete.' }]])
    expect(onCompletion).not.toHaveBeenCalled()
    expect(runMember).toHaveBeenCalledOnce()
  } finally { office.dispose(); vi.restoreAllMocks(); vi.useRealTimers() }
})
