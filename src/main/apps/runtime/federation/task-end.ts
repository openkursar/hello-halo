import { randomUUID } from 'crypto'
import type { TaskEndRequest, TaskEndResponse } from './protocol-m2'

interface PendingEnd {
  officeId: string
  host: string
  epochId: string
  finish(error?: string): void
}

/** The host publishes the canonical task; a receipt alone never changes a replica. */
export function createTaskEndRequests() {
  const pending = new Map<string, PendingEnd>()

  function request(officeId: string, epochId: string, host: string, fromNode: string, send: (frame: TaskEndRequest) => void, expectedEnd?: number) {
    const fid = randomUUID()
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => finish('timeout'), 10_000)
      function finish(error?: string) {
        clearTimeout(timer)
        pending.delete(fid)
        if (error) {
          console.warn(`[TaskEnd] request failed office=${officeId} epoch=${epochId} reason=${error}`)
          reject(new Error(`Task end failed: ${error}`))
        } else resolve()
      }
      pending.set(fid, { officeId, epochId, host, finish })
      try {
        const frame = { officeId, fromNode, epochId, fid }
        send(expectedEnd === undefined ? { ...frame, kind: 'task-end-request' } : { ...frame, kind: 'task-end-check', expectedEnd })
      } catch {
        finish('send-failed')
      }
    })
  }

  function receive(officeId: string, from: string, frame: TaskEndResponse) {
    const item = pending.get(frame.reFid)
    if (!item || item.host !== from || frame.fromNode !== from || item.officeId !== officeId || frame.officeId !== officeId || item.epochId !== frame.epochId) {
      console.warn(`[TaskEnd] ignored unmatched response office=${officeId} from=${from}`)
      return
    }
    item.finish(frame.ok === true ? undefined : 'refused')
  }

  function close(officeId: string) {
    for (const item of pending.values()) if (item.officeId === officeId) item.finish('disconnected')
  }

  return { request, receive, close }
}
