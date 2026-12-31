import { open } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { dirname, join } from 'node:path'

async function endpoint(database: string, runId: string) {
  if (!/^[a-f0-9-]{36}$/.test(runId)) throw new Error('USAGE_LEDGER_BUSY')
  const name = `.halo-usage-${runId}`
  if (process.platform === 'win32') return { path: `\\\\.\\pipe\\${name}` }
  if (process.platform !== 'linux') return { path: join('/tmp', name) }
  // Bind inside the shared volume, not the container's private /tmp or abstract socket namespace.
  const directory = dirname(database)
  const path = join(directory, name)
  if (Buffer.byteLength(path) < 108) return { path }
  // libuv needs this short alias until it removes its own socket on close.
  const handle = await open(directory, 'r')
  return { path: `/proc/self/fd/${handle.fd}/${name}`, handle }
}

// Only the host owns this endpoint. A retired or restarted writer must not look like a dead host.
export async function advertiseHost(database: string, runId: string) {
  const { path, handle } = await endpoint(database, runId)
  const server = createServer(socket => socket.destroy())
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(path, () => { server.removeListener('error', reject); resolve() })
    })
  } catch (error) {
    await handle?.close()
    throw error
  }
  server.on('error', (error: NodeJS.ErrnoException) => console.warn('[Usage] Host presence listener failed', { code: error.code }))
  server.unref()
  return () => server.close(() => {
    void handle?.close().catch(() => console.warn('[Usage] Could not release host presence directory'))
  })
}

export async function requireAbsentHost(database: string, runId: string) {
  const { path, handle } = await endpoint(database, runId)
  try {
    await new Promise<void>((resolve, reject) => {
      const socket = connect(path)
      const busy = () => { socket.destroy(); reject(new Error('USAGE_LEDGER_BUSY')) }
      socket.once('connect', busy)
      socket.setTimeout(2_000, busy)
      socket.once('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') resolve()
        else busy()
      })
    })
  } finally { await handle?.close() }
}
