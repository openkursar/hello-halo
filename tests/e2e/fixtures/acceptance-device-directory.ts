import express from 'express'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

export async function serveDeviceDirectory() {
  const root = process.env.HALO_TEST_WEB || 'dist-web'
  const html = (await readFile(join(root, 'index.html'), 'utf8')).replace('</head>',
    '<meta name="halo-device-directory-v1" content="./fleet/"></head>')
  const devices = [
    { id: 'desktop-a', name: 'Alpha', online: true },
    { id: 'desktop-b', name: 'Beta', online: true },
  ]
  let current = devices[0]
  let rejectNext = false
  const selections: unknown[] = []
  const unexpected: string[] = []
  const documents: string[] = []
  const app = express()
  app.get('/portal/', (_req, res) => {
    documents.push(current.id)
    res.set('Cache-Control', 'no-store').send(html)
  })
  app.use('/portal', express.static(root, { index: false }))
  app.get('/portal/fleet/devices', (_req, res) => res.json({ currentDeviceId: current.id, devices }))
  app.post('/portal/fleet/select', express.json(), (req, res) => {
    selections.push(req.body)
    const target = devices.find(device => device.id === req.body?.deviceId)
    if (!target) return res.sendStatus(400)
    if (rejectNext) {
      rejectNext = false
      return res.sendStatus(409)
    }
    current = target
    res.sendStatus(204)
  })

  // Ordinary Web reads the selected desktop's workspace independently of the directory.
  const workspace = () => ({ id: current.id, name: `Workspace ${current.name}`, path: '/work', isTemp: false })
  app.get('/portal/api/config', (_req, res) => res.json({ success: true, data: { modelConfigSkipped: true, aiSources: { sources: [] } } }))
  app.get('/portal/api/spaces', (_req, res) => res.json({ success: true, data: [workspace()] }))
  app.get('/portal/api/spaces/:id', (_req, res) => res.json({ success: true, data: workspace() }))
  app.use('/portal/api', (req, res, next) => {
    if (req.path.startsWith('/relay/')) return next()
    res.json({ success: true, data: [] })
  })
  app.use((req, res) => {
    if (req.path !== '/favicon.ico') unexpected.push(`${req.method} ${req.path}`)
    res.sendStatus(404)
  })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}/portal/`, documents, selections, unexpected,
    rejectNextSelection() { rejectNext = true },
    close() { server.closeAllConnections(); server.close() },
  }
}
