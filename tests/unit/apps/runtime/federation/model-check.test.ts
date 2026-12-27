import { describe, expect, it, vi } from 'vitest'
import { createModelCheckLink } from '../../../../../src/main/apps/runtime/federation/model-check'
import type { ModelCheckFrame } from '../../../../../src/main/apps/runtime/federation/protocol-m2'

const item = { teamId: 't', epochId: 'e', appId: 'a', activityId: 'failure' }

describe('owner-side model checks', () => {
  it('routes a check through the host to the owner and returns only the verdict', async () => {
    const nodes = new Map<string, ReturnType<typeof createModelCheckLink>>()
    const owner = vi.fn(async () => true)
    for (const node of ['viewer', 'host', 'owner']) {
      nodes.set(node, createModelCheckLink({
        self: () => node, authority: () => node === 'host' ? null : 'host', serves: (_, peer) => peer === 'viewer',
        send: (office, peer, frame) => nodes.get(peer)!.receive(office, node, frame),
        serve: node === 'owner' ? owner : request => nodes.get(node)!.request(request, 'owner'),
      }))
    }
    expect(await nodes.get('viewer')!.request(item, 'owner')).toBe(true)
    expect(owner).toHaveBeenCalledWith(item, true)
  })
  it('rejects a forged success and an offline owner', async () => {
    const frames: ModelCheckFrame[] = []
    const link = createModelCheckLink({ self: () => 'host', authority: () => null, serves: () => false,
      send: (_, __, frame) => { frames.push(frame) }, serve: async () => false })
    const result = link.request(item, 'owner')
    link.receive('t', 'other', { ...frames[0], kind: 'model-result', fromNode: 'other', reFid: frames[0].fid, ok: true })
    link.close('t')
    expect(await result).toBe(false)
  })
})
