import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, unlinkSync } from 'node:fs'
import type { AddressInfo, Socket } from 'node:net'
import { join } from 'node:path'
import { createServer } from 'node:tls'
import type { MailBackend } from './acceptance-mail'

interface ImapRedirect { restoreImapPort?: () => number }

// Serialized into the isolated Electron process. Keep the production TLS options intact.
export function redirectImapPort(_electron: unknown, port: number) {
  const state = globalThis as unknown as ImapRedirect
  if (state.restoreImapPort || !Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid IMAP fixture binding')
  const tls = process.getBuiltinModule('node:tls') as typeof import('node:tls')
  const original = tls.connect
  let connections = 0
  const redirect = function (...args: unknown[]) {
    const options = args[0] as import('node:tls').ConnectionOptions
    if (Number(options?.port ?? options) !== 993) return Reflect.apply(original, tls, args)
    if (options.host !== '127.0.0.1' || options.path || options.socket) throw new Error('Refused a non-fixture IMAP connection')
    args[0] = { ...options, port }
    const socket = Reflect.apply(original, tls, args)
    socket.prependOnceListener('secureConnect', () => {
      if (socket.remoteAddress !== '127.0.0.1' || socket.remotePort !== port) socket.destroy(new Error('Unexpected IMAP endpoint'))
      else connections++
    })
    return socket
  }
  tls.connect = redirect as typeof original
  state.restoreImapPort = () => {
    if (tls.connect !== redirect) throw new Error('IMAP fixture lost its redirect')
    tls.connect = original
    delete state.restoreImapPort
    return connections
  }
}

export function restoreImapPort() {
  return (globalThis as unknown as ImapRedirect).restoreImapPort?.()
}

function fixtureCertificate(directory: string) {
  const file = join(directory, 'imap-key.pem')
  const cert = execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', file, '-days', '1', '-subj', '/CN=127.0.0.1'], { timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] })
  try { return { cert, key: readFileSync(file) } } finally { unlinkSync(file) }
}

/** Read-only IMAP subset. Only the synthetic owner, folder and UID have data. */
export async function startAcceptanceImap({ directory, accounts }: Pick<MailBackend, 'directory' | 'accounts'>) {
  const { user, password } = accounts.primary
  if (user !== 'owner@acceptance.test' || !password.startsWith('local-only-')) throw new Error('Expected the owned mail fixture')
  const folder = 'Projects/Review'
  const subject = `Review ${randomUUID()}`
  const text = `Selected message ${randomUUID()}`
  const attachment = randomBytes(24)
  const filename = 'evidence.bin'
  const mime = 'Content-Type: text/plain; charset=utf-8\r\n\r\n'
  const fileMime = `Content-Type: application/octet-stream\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="${filename}"\r\n\r\n`
  const raw = [
    `To: ${user}`, 'From: sender@acceptance.test', `Subject: ${subject}`, 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="parts"', '',
    '--parts', mime + text, '--parts', fileMime + attachment.toString('base64'), '--parts--', '',
  ].join('\r\n')
  const parts = new Map([['1.MIME', mime], ['1', text], ['2.MIME', fileMime], ['', raw]])
  const structure = `(("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" ${text.length} 1)("APPLICATION" "OCTET-STREAM" NIL NIL NIL "BASE64" 32 NIL ("ATTACHMENT" ("FILENAME" "${filename}"))) "MIXED")`
  const envelope = `(NIL "${subject}" ((NIL NIL "sender" "acceptance.test")) NIL NIL ((NIL NIL "owner" "acceptance.test")) NIL NIL NIL "<selected@acceptance.test>")`
  const receipts: string[] = []
  const errors: string[] = []
  const sockets = new Set<Socket>()
  const server = createServer(fixtureCertificate(directory), socket => {
    let authenticated = false
    let selected = false
    let pending = ''
    socket.write('* OK Isolated IMAP fixture\r\n')
    const handle = (line: string) => {
      const [, tag, command, args] = /^(\w+) ((?:UID )?[A-Z]+) ?(.*)$/.exec(line) ?? []
      const reply = (data = '') => socket.write(`${data}${tag} OK completed\r\n`)
      const refuse = () => { errors.push(command || 'invalid command'); socket.write(`${tag} NO Outside fixture scope\r\n`) }
      if (command === 'CAPABILITY') return reply('* CAPABILITY IMAP4rev1 NAMESPACE\r\n')
      if (command === 'LOGOUT') { reply('* BYE closing\r\n'); return socket.end() }
      if (command === 'LOGIN' && args === `"${user}" "${password}"`) { authenticated = true; return reply() }
      if (!authenticated) return refuse()
      if (command === 'NAMESPACE') return reply('* NAMESPACE (("" "/")) NIL NIL\r\n')
      if (command === 'LIST' || command === 'LSUB') return reply(`* ${command} () "/" "${folder}"\r\n`)
      if (command === 'NOOP') return reply()
      if (command === 'SELECT' && (args === folder || args === `"${folder}"`)) {
        selected = true
        return reply('* 1 EXISTS\r\n* FLAGS (\\Seen)\r\n* OK [UIDVALIDITY 1] valid\r\n* OK [UIDNEXT 43] next\r\n')
      }
      if (!selected) return refuse()
      if (command === 'UID SEARCH' && ['ALL', 'UNSEEN', `SUBJECT "${subject}"`].includes(args)) {
        receipts.push(args === 'ALL' || args === 'UNSEEN' ? args : 'SUBJECT')
        return reply('* SEARCH 42\r\n')
      }
      if (command !== 'UID FETCH' || !args.startsWith('42 ')) return refuse()
      const fields = ['UID 42']
      if (args.includes('ENVELOPE')) fields.push(`ENVELOPE ${envelope}`)
      if (args.includes('BODYSTRUCTURE')) fields.push(`BODYSTRUCTURE ${structure}`)
      if (args.includes('FLAGS')) fields.push('FLAGS ()')
      for (const [, section] of args.matchAll(/BODY\.PEEK\[([^\]]*)\]/gi)) {
        const value = parts.get(section.toUpperCase())
        if (value === undefined) return refuse()
        fields.push(`BODY[${section}] {${Buffer.byteLength(value)}}\r\n${value}`)
      }
      receipts.push(`${folder} UID FETCH ${args}`)
      return reply(`* 1 FETCH (${fields.join(' ')})\r\n`)
    }
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      pending += chunk
      if (pending.length > 8192) return socket.destroy()
      const lines = pending.split('\r\n')
      pending = lines.pop()!
      for (const line of lines) handle(line)
    })
    socket.on('error', error => errors.push(error.name))
  })
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return {
    port: (server.address() as AddressInfo).port, folder, subject, text, filename, attachment, receipts, errors,
    async close() {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    },
  }
}
