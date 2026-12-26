import { request, type IncomingHttpHeaders } from 'node:http'
import { performServerHandshake, type ServerHttp2Stream, type IncomingHttpHeaders as H2Headers } from 'node:http2'
import { isIP } from 'node:net'
import { connect } from 'node:tls'

const capabilities = ['http-stream', 'ws-connect']
const host = '127.0.0.1'
const fields = ['accept', 'accept-language', 'content-type', 'content-length', 'authorization', 'range', 'if-range', 'if-none-match', 'if-modified-since', 'user-agent']
const responseFields = ['content-type', 'content-length', 'content-disposition', 'accept-ranges', 'content-range', 'cache-control', 'etag', 'last-modified', 'retry-after', 'content-encoding']
function pick(input: IncomingHttpHeaders, names: string[]) {
  const result: Record<string, string> = {}
  for (const key of names) {
    const value = input[key]
    if (typeof value === 'string') result[key] = value
  }
  return result
}

// Only a WebSocket handshake on /ws may cross CONNECT. Reconstruct it rather
// than piping an arbitrary HTTP request (or a second request) to loopback.
function bridge(stream: ServerHttp2Stream, port: number, headers: H2Headers, register: ReverseOptions['registerViewer']) {
  stream.respond({ ':status': 200 })
  let head = Buffer.alloc(0)
  const timer = setTimeout(() => stream.destroy(), 10000)
  stream.once('close', () => clearTimeout(timer))
  function parse(chunk: Buffer) {
    head = Buffer.concat([head, chunk])
    if (head.length > 16384) return stream.destroy()
    if (!head.includes('\r\n\r\n')) return
    stream.pause()
    stream.off('data', parse)
    const lines = head.toString('latin1').split('\r\n')
    const key = lines.find(line => /^sec-websocket-key: /i.test(line))?.slice(19)
    if (lines[0] !== 'GET /ws HTTP/1.1' || !key || !/^[\w+/]{22}==$/.test(key)) return stream.destroy()
    const viewer = register?.(headers['x-halo-viewer'], headers['user-agent'])
    if (viewer) stream.once('close', viewer.dispose)
    const req = request({ host, port, path: '/ws', agent: false, headers: {
      ...(viewer && { 'X-Halo-Viewer-Ref': viewer.ref }),
      Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key, 'X-Halo-Remote-User': 'relay'
    } })
    req.on('error', () => stream.destroy())
    req.on('response', response => { response.destroy(); stream.destroy() })
    stream.once('close', () => req.destroy())
    req.on('upgrade', (response, socket, extra) => {
      clearTimeout(timer)
      if (stream.destroyed || response.statusCode !== 101) return socket.destroy()
      stream.once('close', () => socket.destroy())
      socket.on('error', () => stream.destroy())
      socket.once('close', () => stream.end())
      stream.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${response.headers['sec-websocket-accept']}\r\n\r\n`)
      if (extra.length) stream.write(extra)
      stream.pipe(socket).pipe(stream)
    })
    req.end()
  }
  stream.on('data', parse)
}

function forward(stream: ServerHttp2Stream, headers: H2Headers, port: number) {
  const path = headers[':path'] ?? ''
  const method = headers[':method'] ?? ''
  if (!['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'].includes(method) || !path.startsWith('/api/') || /[\\\r\n#]/.test(path) || !new URL(path, 'http://localhost').pathname.startsWith('/api/')) return stream.destroy()
  const local = request({ host, port, method, path, headers: { ...pick(headers, fields), 'x-halo-remote-user': 'relay' } }, response => {
    if (stream.destroyed) return response.destroy()
    stream.respond({ ':status': response.statusCode ?? 502, ...pick(response.headers, responseFields) })
    response.on('error', () => stream.close(2)) // INTERNAL_ERROR, never a clean truncated EOF
    stream.once('close', () => response.destroy())
    response.pipe(stream)
  })
  local.on('error', () => stream.close(2))
  stream.once('close', () => local.destroy())
  stream.pipe(local)
}

export interface ReverseOptions {
  hostname: string; port: number; localPort: number; ca?: string[]
  deviceId: string; ticket: string; grantEpoch: string; signal: AbortSignal
  registerViewer?: (encoded: unknown, agent: unknown) => { ref: string; dispose: () => void }
  activated: () => void
}

export function serveReverse(options: ReverseOptions): Promise<void> {
  return new Promise(resolve => {
    const { hostname, port, localPort, deviceId, ticket, grantEpoch, signal } = options
    if (signal.aborted) return resolve()
    const socket = connect({ host: hostname, port, ca: options.ca, rejectUnauthorized: true, minVersion: 'TLSv1.3',
      servername: isIP(hostname) ? undefined : hostname, ALPNProtocols: ['h2'] })
    const close = () => { socket.destroy() }
    const timeout = setTimeout(close, 10000)
    signal.addEventListener('abort', close, { once: true })
    socket.on('error', close)
    socket.once('close', () => { clearTimeout(timeout); signal.removeEventListener('abort', close); resolve() })
    socket.once('secureConnect', () => {
      if (!socket.authorized || socket.alpnProtocol !== 'h2' || signal.aborted) return close()
      const session = performServerHandshake(socket, { settings: { maxConcurrentStreams: 44 } })
      session.on('error', close)
      session.once('close', close)
      session.setTimeout(90000, close)
      let phase = 'session'
      let ws = 0
      let http = 0
      session.on('stream', (stream, headers) => {
        stream.on('error', () => {})
        try {
          if (headers[':authority'] !== 'halo-ws:443') return stream.destroy()
          const path = headers[':path'] ?? ''
          if (phase !== 'active') {
            if (headers[':method'] !== 'POST' || path !== `/_halo/${phase}` || phase === 'reading') return close()
            const step = phase
            phase = 'reading'
            let data = Buffer.alloc(0)
            stream.on('data', chunk => {
              const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
              if (data.length + bytes.length > 16384) return close()
              data = Buffer.concat([data, bytes])
            })
            stream.on('end', () => {
              try {
                const body = JSON.parse(data.toString())
                if (body.version !== 1 || signal.aborted || stream.destroyed) return close()
                if (step === 'session') {
                  if (!/^[a-f0-9]{64}$/.test(body.nonce) || !Array.isArray(body.required) || !body.required.every((c: string) => capabilities.includes(c))) return close()
                  phase = 'activate'
                  stream.respond({ ':status': 200, 'content-type': 'application/json' })
                  stream.end(JSON.stringify({ version: 1, nonce: body.nonce, deviceId, ticket, grantEpoch, capabilities }))
                } else {
                  if (!/^[a-f0-9]{64}$/.test(body.sessionId) || !Array.isArray(body.accepted) || !capabilities.every(c => body.accepted.includes(c))) return close()
                  phase = 'active'
                  clearTimeout(timeout)
                  stream.respond({ ':status': 204 })
                  stream.end()
                  options.activated()
                }
              } catch { close() }
            })
            return
          }
          if (path === '/_halo/ping' && headers[':method'] === 'POST') {
            stream.resume(); stream.respond({ ':status': 204 }); stream.end(); return
          }
          if (headers[':method'] === 'CONNECT') {
            if (ws >= 8) return stream.destroy()
            ws++; stream.once('close', () => { ws-- })
            return bridge(stream, localPort, headers, options.registerViewer)
          }
          if (http >= 32) return stream.destroy()
          http++; stream.once('close', () => { http-- })
          forward(stream, headers, localPort)
        } catch { stream.destroy() }
      })
    })
  })
}
