const http = require('node:http')
const { WebSocketServer } = require('ws')
const { serveReverse } = require('../../../src/main/services/remote/reverse-http2.ts')
const origin = http.createServer((req, res) => {
  if (req.url === '/api/download') {
    const block = Buffer.alloc(65536, 65)
    let left = 256
    function pump() {
      while (left-- > 0) if (!res.write(block)) return res.once('drain', pump)
      res.end()
    }
    pump()
  } else req.pipe(res)
})
new WebSocketServer({ server: origin, path: '/ws' }).on('connection', ws => {
  ws.on('error', () => {})
  ws.on('message', (data, binary) => ws.send(data, { binary }))
})
origin.listen(0, '127.0.0.1', async () => {
  await serveReverse({ hostname: '127.0.0.1', port: Number(process.argv[2]), ca: Buffer.from(process.argv[3], 'base64'),
    deviceId: process.env.TEST_DEVICE || 'test-device', grantEpoch: process.env.TEST_EPOCH || 'epoch', ticket: process.env.TEST_TICKET || 'test-ticket', signal: new AbortController().signal,
    localPort: origin.address().port, activated() {} })
  origin.closeAllConnections()
  origin.close()
})
