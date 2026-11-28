/**
 * That a person's mailbox refused the sign-in's password, kept between runs so
 * a restart does not hand that password to the mail server once more: each
 * refused try counts toward locking the person's domain account. Holds a
 * digest of the person and the address, never a secret, in a file outside the
 * credential directory (which every run clears).
 */

import { createHash, randomUUID } from 'crypto'
import { promises as fsp } from 'fs'
import { dirname } from 'path'

interface Refusal {
  person: string
  address: string
}

function personDigest(subject: string): string {
  return createHash('sha256').update(subject).digest('hex')
}

export class MailboxRefusalRecord {
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly file: string, private readonly log: Pick<Console, 'warn'>) {}

  /** Whether this person's mailbox at this address refused; a record of anyone or anything else is dropped. */
  refused(subject: string, address: string): Promise<boolean> {
    return this.serialize(async () => {
      const record = await this.read()
      if (!record) return false
      if (record.person === personDigest(subject) && record.address.toLowerCase() === address.toLowerCase()) return true
      await this.remove()
      return false
    })
  }

  remember(subject: string, address: string): Promise<void> {
    return this.serialize(async () => {
      const record: Refusal = { person: personDigest(subject), address }
      try {
        await fsp.mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
        const temporary = `${this.file}.${randomUUID()}.tmp`
        await fsp.writeFile(temporary, JSON.stringify(record), { mode: 0o600, flag: 'wx' })
        await fsp.rename(temporary, this.file)
      } catch {
        this.log.warn('[EnterpriseIdentity] Could not record that the mailbox refused the sign-in password; the next run may try it once more')
      }
    })
  }

  forget(): Promise<void> {
    return this.serialize(() => this.remove())
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task)
    this.queue = run.catch(() => undefined)
    return run
  }

  private async read(): Promise<Refusal | undefined> {
    try {
      const record = JSON.parse(await fsp.readFile(this.file, 'utf8')) as Partial<Refusal>
      if (typeof record.person === 'string' && /^[a-f0-9]{64}$/.test(record.person) &&
          typeof record.address === 'string' && record.address.length <= 254) {
        return { person: record.person, address: record.address }
      }
      this.log.warn('[EnterpriseIdentity] Mailbox refusal record malformed; dropping it')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      this.log.warn('[EnterpriseIdentity] Mailbox refusal record unreadable; dropping it')
    }
    await this.remove()
    return undefined
  }

  private async remove(): Promise<void> {
    try {
      await fsp.rm(this.file, { force: true })
    } catch {
      this.log.warn('[EnterpriseIdentity] Could not remove the mailbox refusal record')
    }
  }
}
