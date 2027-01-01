import { describe, expect, it, vi } from 'vitest'
import { rejectRemoteModelCheck } from '../../../../../src/main/apps/runtime/federation/model-check'
import type { ModelCheckFrame } from '../../../../../src/main/apps/runtime/federation/protocol-m2'

const request: ModelCheckFrame = { kind: 'model-check', officeId: 't', epochId: 'e', appId: 'a', activityId: 'failure', fromNode: 'viewer', fid: 'probe' }

describe('legacy remote model checks', () => {
  it('returns only a refusal to a viewer or an authority, without forwarding the probe', () => {
    for (const from of ['viewer', 'authority']) {
      const send = vi.fn()
      rejectRemoteModelCheck('t', from, { ...request, fromNode: from }, 'owner', send)
      expect(send).toHaveBeenCalledTimes(1)
      expect(send).toHaveBeenCalledWith({ ...request, kind: 'model-result', fromNode: 'owner', reFid: 'probe', fid: expect.any(String), ok: false })
    }
  })

  it('never replies to a forged request or a result', () => {
    const send = vi.fn()
    rejectRemoteModelCheck('t', 'other', request, 'owner', send)
    rejectRemoteModelCheck('other', 'viewer', request, 'owner', send)
    rejectRemoteModelCheck('t', 'viewer', { ...request, kind: 'model-result', reFid: 'probe', ok: true }, 'owner', send)
    expect(send).not.toHaveBeenCalled()
  })
})
