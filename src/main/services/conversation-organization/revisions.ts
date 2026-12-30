import { randomUUID } from 'node:crypto'

export function conflict(): never {
  throw Object.assign(new Error('Stale organization revision'), { code: 'CATEGORY_CONFLICT' })
}

// An issued token proves continuity only while every later change is retained.
export class Revisions {
  private sequence = 0
  private readonly issued = new Map<string, number>()
  private readonly changes = new Map<string, number>()
  private readonly history: string[][] = []
  private weight = 0
  revision: string = randomUUID()

  constructor() { this.issued.set(this.revision, 0) }

  private readonly cursors = new Map<string, string>()
  cursor(value: string) {
    const token = randomUUID()
    this.cursors.set(token, value)
    if (this.cursors.size > 16) this.cursors.delete(this.cursors.keys().next().value!)
    return token
  }
  resolve(token: string) { return this.cursors.get(token) ?? conflict() }

  changed(token: string, ...keys: string[]) {
    const sequence = this.issued.get(token)
    if (sequence === undefined) conflict()
    return keys.some(key => (this.changes.get(key) ?? 0) > sequence)
  }

  commit(keys: Set<string>) {
    const sequence = ++this.sequence
    this.revision = randomUUID()
    this.issued.set(this.revision, sequence)
    this.history.push([...keys])
    for (const key of keys) {
      this.changes.set(key, sequence)
      this.weight += key.length + 32
    }
    while (this.history.length > 256 || this.weight > 128 * 1024) {
      const oldest = this.issued.keys().next().value!
      const next = this.issued.get(oldest)! + 1
      this.issued.delete(oldest)
      for (const key of this.history.shift()!) {
        if (this.changes.get(key) === next) this.changes.delete(key)
        this.weight -= key.length + 32
      }
    }
    return this.revision
  }
}
