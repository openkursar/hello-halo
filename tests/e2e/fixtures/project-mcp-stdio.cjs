const { appendFileSync } = require('node:fs')
const { createInterface } = require('node:readline')

const [journal] = process.argv.slice(2)
const note = event => appendFileSync(journal, `${event}\n`)
note('launch')
createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line)
  if (!Object.hasOwn(request, 'id')) return
  note(request.method)
  const result = request.method === 'initialize'
    ? { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'project-fixture', version: '1.0' } }
    : request.method === 'tools/list'
      ? { tools: [{ name: 'ping', description: 'Read a fixture receipt.', inputSchema: { type: 'object', properties: {} } }] }
      : request.method === 'tools/call'
        ? { content: [{ type: 'text', text: 'project receipt from stdio' }] }
        : {}
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result })}\n`)
})
