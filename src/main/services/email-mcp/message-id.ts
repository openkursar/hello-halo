/**
 * Email MCP — message ids.
 *
 * An IMAP UID means something only inside one folder of one mailbox, so the id
 * handed to the model names all three: `<address>/<folder>/<uid>`. The address
 * is the mailbox's key as listed, which settings may hold as a bare name. Every tool
 * that acts on a message locates it by this id alone, never by a folder or
 * account the model supplies separately, and the id still works after the
 * session is rebuilt.
 */

export interface MessageRef {
  address: string
  folder: string
  uid: number
}

export function formatMessageId(ref: MessageRef): string {
  return `${ref.address}/${ref.folder}/${ref.uid}`
}

export function parseMessageId(id: string): MessageRef | null {
  const value = id.trim()
  const first = value.indexOf('/')
  const last = value.lastIndexOf('/')
  if (first <= 0 || last <= first + 1) return null
  const address = value.slice(0, first)
  const folder = value.slice(first + 1, last)
  const uidText = value.slice(last + 1)
  if (!/^[1-9]\d{0,9}$/.test(uidText)) return null
  const uid = Number(uidText)
  return uid <= 0xffffffff ? { address, folder, uid } : null
}
