import { writeFileSync } from 'node:fs'
import { test, expect, managementAcceptance, openManagedConversation, seedManagedConversation } from '../fixtures/acceptance-management'
import { settleReadingLayout } from '../fixtures/acceptance-conversation-reading'
import { join } from 'node:path'

test.setTimeout(120000)

/** A local clock time `daysAgo` calendar days back. */
function localTime(daysAgo: number, hour: number, minute: number): string {
  const day = new Date()
  day.setDate(day.getDate() - daysAgo)
  day.setHours(hour, minute, 0, 0)
  return day.toISOString()
}

test('a saved conversation shows group times and individual message times on hover', managementAcceptance('conversations.read.time'), async ({ managementApp, window }, info) => {
  const turns = [
    { role: 'user', at: localTime(3, 15, 20) },
    { role: 'assistant', at: localTime(3, 15, 21) },
    { role: 'user', at: localTime(3, 15, 24) },
    { role: 'assistant', at: localTime(3, 15, 25) },
    // A new day begins; the reply below answers it across midnight.
    { role: 'user', at: localTime(2, 23, 50) },
    { role: 'assistant', at: localTime(1, 0, 20) },
    { role: 'user', at: localTime(1, 0, 30) },
    { role: 'assistant', at: localTime(1, 0, 31) },
    { role: 'user', at: localTime(1, 9, 0) },
    { role: 'assistant', at: localTime(1, 9, 2) },
    { role: 'user', at: localTime(0, 0, 0) },
    { role: 'assistant', at: localTime(0, 0, 0) },
  ]
  const labelled = [0, 4, 8, 10]
  const token = Math.random().toString(36).slice(2, 8)
  const seeded = await seedManagedConversation(window, 'halo-temp', `Read when it was said ${token}`, turns.map((turn, index) => ({ role: turn.role, content: `Time ${token} message ${index + 1}` })))
  const file = join(managementApp.profile, '.halo/temp/conversations', `${seeded.id}.json`)
  const stored = JSON.parse(JSON.stringify(seeded)) as { messages: Array<{ timestamp: string }> }
  stored.messages.forEach((message, index) => { message.timestamp = turns[index].at })
  writeFileSync(file, JSON.stringify(stored, null, 2))

  const reopened = await managementApp.restart()
  await reopened.setViewportSize({ width: 1280, height: 800 })
  await openManagedConversation(reopened, seeded.title)
  const scroller = reopened.getByTestId('transcript-scroller')
  await expect(scroller.locator(`[data-message-id="${seeded.messages.at(-1)!.id}"]`)).toBeVisible()
  await settleReadingLayout(reopened)

  const labels = scroller.locator('time[datetime]')
  await expect(labels).toHaveCount(labelled.length)
  const found = await labels.evaluateAll(nodes => nodes.map(node => ({
    datetime: node.getAttribute('datetime'),
    text: node.textContent ?? '',
    before: node.closest<HTMLElement>('[data-transcript-index]')?.querySelector<HTMLElement>('[data-message-id]')?.dataset.messageId ?? null,
    centred: (() => {
      const box = node.getBoundingClientRect()
      const column = node.parentElement!.getBoundingClientRect()
      return Math.abs((box.left + box.right) / 2 - (column.left + column.right) / 2) <= 2
    })(),
  })))
  expect(found.map(label => label.before)).toEqual(labelled.map(index => seeded.messages[index].id))
  expect(found.map(label => label.datetime)).toEqual(labelled.map(index => turns[index].at))
  expect(found.every(label => label.centred)).toBe(true)
  expect(found[0].text).not.toMatch(/^(Today|Yesterday)/)
  expect(found[1].text).not.toMatch(/^(Today|Yesterday)/)
  expect(found[2].text).toMatch(/^Yesterday /)
  expect(found[3].text).toMatch(/^Today /)

  await scroller.screenshot({ path: info.outputPath('conversation-time-dark-desktop.png') })
  for (const index of [2, 5]) {
    const bubble = scroller.locator(`[data-message-id="${seeded.messages[index].id}"] .message-${turns[index].role}`)
    await bubble.locator('[data-message-content]').hover()
    const localTime = await reopened.evaluate(at => new Date(at).toLocaleString('en'), turns[index].at)
    await expect(bubble).toHaveAttribute('title', localTime)
    await reopened.mouse.move(0, 0)
    await expect(bubble).not.toHaveAttribute('title')
  }
  await reopened.setViewportSize({ width: 390, height: 800 })
  await settleReadingLayout(reopened)
  await expect(labels).toHaveCount(labelled.length)
  await scroller.screenshot({ path: info.outputPath('conversation-time-dark-390.png') })
  await info.attach('conversation-time-labels', { body: JSON.stringify({ conversationId: seeded.id, labels: found }, null, 2), contentType: 'application/json' })
})
