import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { randomBytes } from 'node:crypto'

export interface ModelListRequest {
  path: string
  authorized: boolean
  status: number
}

export type ModelListBehaviour =
  | { kind: 'list'; delayMs?: number }
  | { kind: 'refuse'; status: number; text: string; delayMs?: number }
  /** The connection breaks before any answer, as when the gateway is out of reach. */
  | { kind: 'unreachable' }

export interface ModelListGateway {
  /** Ends in /v1 behind a path prefix, the way a company gateway is addressed. */
  baseUrl: string
  /** The one key the gateway accepts. */
  key: string
  /** Every model-list request the gateway received, newest last. */
  requests: ModelListRequest[]
  behave(behaviour: ModelListBehaviour): void
  close(): Promise<void>
}

/** A loopback gateway that serves an OpenAI-style model list and, on request, plain-text refusals. */
export async function startModelListGateway(models: string[]): Promise<ModelListGateway> {
  const key = `local-only-${randomBytes(18).toString('hex')}`
  const requests: ModelListRequest[] = []
  const sockets = new Set<import('node:net').Socket>()
  let behaviour: ModelListBehaviour = { kind: 'list' }
  const prefix = '/gateway/v1'

  const server: Server = createServer((request, response) => {
    const path = (request.url ?? '/').split('?')[0]
    const authorized = request.headers.authorization === `Bearer ${key}`
    const record: ModelListRequest = { path, authorized, status: 0 }
    requests.push(record)
    const send = (status: number, type: string, body: string) => {
      record.status = status
      if (response.destroyed) return
      response.writeHead(status, { 'Content-Type': type, Connection: 'close' })
      response.end(body)
    }
    if (request.method !== 'GET' || path !== `${prefix}/models`) { send(404, 'text/plain', 'not found'); return }
    const current = behaviour
    if (current.kind === 'unreachable') { record.status = -1; request.socket.destroy(); return }
    const respond = current.kind === 'refuse'
      ? () => send(current.status, 'text/plain; charset=utf-8', current.text)
      : !authorized
        ? () => send(401, 'text/plain', 'invalid key')
        : () => send(200, 'application/json', JSON.stringify({ object: 'list', data: models.map(id => ({ id, object: 'model', owned_by: 'local' })) }))
    if (current.delayMs) setTimeout(respond, current.delayMs)
    else respond()
  })
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = (server.address() as AddressInfo).port

  return {
    baseUrl: `http://127.0.0.1:${port}${prefix}`,
    key,
    requests,
    behave(next) { behaviour = next },
    async close() {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}
