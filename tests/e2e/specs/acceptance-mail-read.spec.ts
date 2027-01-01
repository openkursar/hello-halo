import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect, prepareMailPerson, performMailTool } from '../fixtures/acceptance-mail'
import { redirectImapPort, restoreImapPort, startAcceptanceImap } from '../fixtures/acceptance-mail-imap'
import { ON_DEMAND_SCRIPTED_MODEL } from '../fixtures/acceptance-scripted-model'

test.setTimeout(180000)
test.use({ scriptedModel: ON_DEMAND_SCRIPTED_MODEL })

test('mail search and read keep the selected message and attachment across address masking', {
  annotation: { type: 'acceptance', description: JSON.stringify({ caseId: 'assistant-tools.mail.read', evidence: 'integration', mode: 'scripted', variant: {} }) },
}, async ({ mailBackend, acceptanceApp, model, window }, info) => {
  const person = await prepareMailPerson(window, acceptanceApp.profile, mailBackend)
  const imap = await startAcceptanceImap(mailBackend)
  let connections: number | undefined
  try {
    await acceptanceApp.app.evaluate(redirectImapPort, imap.port)
    const invoke = async (name: string, input: Record<string, unknown>) => {
      const result = await performMailTool(window, model, person, name, input)
      expect(result.tool.toolResult?.isError, result.text).toBe(false)
      expect(result.text).not.toContain(mailBackend.accounts.control.user)
      return JSON.parse(result.text.replaceAll(mailBackend.accounts.primary.user, 'o***@acceptance.test'))
    }
    const listed = await invoke('email_list', { folder: imap.folder, unread_only: false, limit: 1 })
    const found = await invoke('email_search', { folder: imap.folder, subject: imap.subject, limit: 1 })
    expect(found.account).toBe('o***@acceptance.test')
    expect(listed.emails).toEqual([expect.objectContaining({ subject: imap.subject, has_attachments: true })])
    expect(found.emails).toEqual([expect.objectContaining({ subject: imap.subject, has_attachments: true })])
    const id = found.emails[0].id
    expect(id).not.toContain('@')
    expect(listed.emails[0].id).toBe(id)
    const detail = await invoke('email_read', { email_id: id, format: 'text', max_body_length: 5000 })
    expect(detail.id).toBe(id)
    expect(detail.body.trim()).toBe(imap.text)
    expect(detail.attachments).toEqual([expect.objectContaining({ filename: imap.filename })])
    const path = join(person.directory, imap.filename)
    await invoke('email_attachment_download', { email_id: detail.id, filename: detail.attachments[0].filename, save_path: path })
    expect(readFileSync(path)).toEqual(imap.attachment)
    expect(imap.receipts).toEqual(expect.arrayContaining(['ALL', 'SUBJECT', expect.stringContaining('BODY.PEEK[]')]))
    expect(imap.errors).toEqual([])
    expect(mailBackend.smtp.receipts).toEqual([])
  } finally {
    try {
      connections = await acceptanceApp.app.evaluate(restoreImapPort)
      await info.attach('imap-requests', { body: JSON.stringify({ connections, receipts: imap.receipts, errors: imap.errors }), contentType: 'application/json' })
    } finally { await imap.close() }
  }
  expect(connections).toBeGreaterThan(0)
})
