import { createHash } from 'crypto'
import { addressKey, sameAddress } from './accounts'

export interface MessageRef {
  address: string
  /** Exact IMAP name selected by list/search, not a friendly folder alias. */
  folder: string
  uid: number
}

type ParsedMessageId = MessageRef | { fingerprint: string; folder: string; uid: number }

// A routing hint, not authorization. Binding all three fields detects a miscopied folder or UID.
function fingerprint(address: string, folder: string, uid: number): string {
  return createHash('sha256').update(JSON.stringify([addressKey(address), folder, uid])).digest('base64url').slice(0, 16)
}

export function formatMessageId({ address, folder, uid }: MessageRef): string {
  return `m1.${fingerprint(address, folder, uid)}.${Buffer.from(folder).toString('base64url')}.${uid}`
}

export function parseMessageId(id: string): ParsedMessageId | null {
  const value = id.trim()
  const first = value.indexOf('/')
  if (first === -1) {
    const match = /^m1\.([\w-]{16})\.([\w-]+)\.([1-9]\d{0,9})$/.exec(value)
    if (!match) return null
    const folder = Buffer.from(match[2], 'base64url').toString('utf8')
    const uid = Number(match[3])
    if (Buffer.from(folder).toString('base64url') !== match[2] || uid > 0xffffffff) return null
    return { fingerprint: match[1], folder, uid }
  }

  // Earlier sessions used address/folder/uid; only the folder can contain more slashes.
  const last = value.lastIndexOf('/')
  if (first === 0 || last <= first + 1) return null
  const address = value.slice(0, first)
  const folder = value.slice(first + 1, last)
  const uidText = value.slice(last + 1)
  if (!/^[1-9]\d{0,9}$/.test(uidText)) return null
  const uid = Number(uidText)
  return uid <= 0xffffffff ? { address, folder, uid } : null
}

export function matchesMailbox(id: ParsedMessageId, address: string): boolean {
  return 'address' in id ? sameAddress(id.address, address) : id.fingerprint === fingerprint(address, id.folder, id.uid)
}
