import { randomUUID } from 'node:crypto'
import type { ModelCheck } from '../../team'
import type { ModelCheckFrame } from './protocol-m2'

interface CheckLink {
  self(): string
  authority(office: string): string | null
  serves(office: string, peer: string): boolean
  send(office: string, peer: string, frame: ModelCheckFrame): void
  serve(item: ModelCheck, localOnly: boolean): Promise<boolean>
}

/** Each hop authenticates its peer. Only the authority can forward to an owner. */
export function createModelCheckLink(link: CheckLink) {
  const pending = new Map<string, { peer: string; item: ModelCheck; finish(ok: boolean): void }>()
  function request(item: ModelCheck, owner: string): Promise<boolean> {
    const { teamId: officeId, epochId, appId, activityId } = item
    const peer = link.authority(officeId) ?? owner
    const fid = randomUUID()
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        console.warn(`[TeamModel] Peer timeout office=${officeId} epoch=${epochId}`)
        finish(false)
      }, 22_000)
      function finish(ok: boolean) {
        clearTimeout(timer)
        pending.delete(fid)
        resolve(ok)
      }
      pending.set(fid, { peer, item, finish })
      try {
        link.send(officeId, peer, { kind: 'model-check', officeId, epochId, appId, activityId, fromNode: link.self(), fid })
      } catch {
        console.warn(`[TeamModel] Peer unavailable office=${officeId} epoch=${epochId}`)
        finish(false)
      }
    })
  }
  function receive(office: string, from: string, frame: ModelCheckFrame) {
    const { officeId, epochId, appId, activityId, fid } = frame
    if (officeId !== office || !from || from !== frame.fromNode || ![epochId, appId, activityId, fid].every(id => typeof id === 'string' && id.length > 0 && id.length <= 512)) {
      console.warn(`[TeamModel] Invalid frame office=${office}`)
      return
    }
    if (frame.kind === 'model-result') {
      const wait = pending.get(frame.reFid)
      if (!wait || wait.peer !== from || wait.item.teamId !== office || wait.item.epochId !== epochId || wait.item.appId !== appId || wait.item.activityId !== activityId) {
        console.warn(`[TeamModel] Unmatched result office=${office}`)
        return
      }
      wait.finish(frame.ok === true)
      return
    }
    const authority = link.authority(office)
    if (authority ? authority !== from : !link.serves(office, from)) {
      console.warn(`[TeamModel] Unverified requester office=${office}`)
      return
    }
    void link.serve({ teamId: office, epochId, appId, activityId }, !!authority).then(ok => {
      link.send(office, from, { kind: 'model-result', officeId, epochId, appId, activityId, fromNode: link.self(), fid: randomUUID(), reFid: fid, ok })
    }).catch(() => console.warn(`[TeamModel] Could not serve check office=${office} epoch=${epochId}`))
  }
  function close(office: string) {
    for (const wait of pending.values()) if (wait.item.teamId === office) wait.finish(false)
  }
  return { request, receive, close }
}
