import { randomUUID } from 'node:crypto'
import type { ModelCheckFrame } from './protocol-m2'

/** Older peers still ask the authority to probe a member. Refuse without forwarding or leaving them waiting. */
export function rejectRemoteModelCheck(office: string, from: string, frame: ModelCheckFrame, self: string, send: (reply: ModelCheckFrame) => void) {
  const { officeId, epochId, appId, activityId, fid } = frame
  if (frame.kind !== 'model-check' || officeId !== office || !from || from === self || from !== frame.fromNode ||
      ![epochId, appId, activityId, fid].every(id => typeof id === 'string' && id.length > 0 && id.length <= 512)) {
    console.warn(`[TeamModel] Unexpected ${frame.kind} office=${office} from=${from}`)
    return
  }
  try {
    send({ kind: 'model-result', officeId, epochId, appId, activityId, fromNode: self, fid: randomUUID(), reFid: fid, ok: false })
    console.warn(`[TeamModel] Remote model check refused office=${office} from=${from}`)
  } catch {
    console.warn(`[TeamModel] Could not return model check refusal office=${office} from=${from}`)
  }
}
