import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { HaloAPI } from '../../../src/preload'
import { CONTINUITY_NOTICE_TEXT } from '../../../src/shared/transcript'
import { acceptance, expect, readAcceptanceConversation, sendAcceptanceMessage, test, waitForAcceptanceIdle } from '../fixtures/acceptance-app'
import { openManagedConversation } from '../fixtures/acceptance-management'
import type { ModelRequest } from '../fixtures/acceptance-model'
import { navigateToChat } from '../fixtures/helpers'

const modelId = 'claude-sonnet-4-5-20250929'
const latestConstraint = 'Use only the verified value amber-218.'
const handover = `The verified value is amber-218. ${latestConstraint}`
const initialReply = 'The original evidence is recorded.'
const continuedReply = 'The retained verified value is amber-218.'

test.use({ sdkEngine: 'halo', aiSource: async ({ model }, use) => {
  await use({ provider: 'anthropic', model: modelId, apiUrl: model.url, apiKey: 'local-scripted-endpoint' })
} })

function unsignedReasoning(request: ModelRequest) {
  for (const [messageIndex, message] of request.messages.entries()) {
    if (!Array.isArray(message.content)) continue
    const blockIndex = message.content.findIndex(block => block.type === 'thinking' && !block.signature)
    if (blockIndex >= 0) return `messages.${messageIndex}.content.${blockIndex}.thinking.signature: Field required`
  }
}

test('manual compaction after reopening keeps evidence when the current model rejects older reasoning', acceptance('chat.messages.manual-compact-mixed-history'), async ({ acceptanceApp, model, window }, info) => {
  test.setTimeout(120000)
  const summaryAttempts: ModelRequest[] = []
  const unexpected: number[] = []
  let continued: ModelRequest | undefined
  const followUp = 'What verified value did we agree to use?'
  model.respond(request => {
    const rejection = unsignedReasoning(request)
    if (request.lastUserText.includes('Prepare a compact handover for another assistant continuing the same task.') || request.lastUserText.includes('<conversation_to_summarize')) {
      summaryAttempts.push(request)
      if (rejection) return { failure: { status: 400, type: 'invalid_request_error', message: rejection } }
      return { text: handover }
    }
    if (request.lastUserText.includes(followUp)) {
      continued = request
      if (rejection) return { failure: { status: 400, type: 'invalid_request_error', message: rejection } }
      return { text: continuedReply }
    }
    if (summaryAttempts.length || request.lastUserText.includes('/compact')) unexpected.push(request.sequence)
    return { text: initialReply }
  })

  await navigateToChat(window)
  const first = await sendAcceptanceMessage(window, `Record the evidence. ${'Observed evidence remains read-only. '.repeat(800)}`)
  for (let index = 0; index < 5; index++) {
    await waitForAcceptanceIdle(window, first.conversationId)
    await sendAcceptanceMessage(window, `Evidence ${index}: ${'Retain the verified project facts. '.repeat(550)}`, { expectedTarget: first })
  }
  await waitForAcceptanceIdle(window, first.conversationId)
  await sendAcceptanceMessage(window, latestConstraint, { expectedTarget: first })
  await waitForAcceptanceIdle(window, first.conversationId)
  const saved = await readAcceptanceConversation(window, first.spaceId, first.conversationId)
  expect(saved.messages.filter(message => message.content === initialReply)).toHaveLength(7)
  const sessionId = await window.evaluate(async ({ spaceId, conversationId }) => {
    const conversation = await (globalThis as unknown as { halo: HaloAPI }).halo.getConversation(spaceId, conversationId)
    return (conversation.data as { sessionId?: string } | undefined)?.sessionId
  }, first)
  expect(sessionId).toBeTruthy()

  let journal = ''
  let original = ''
  const reopened = await acceptanceApp.restart(async profile => {
    const projects = join(profile, 'sdk-state', 'projects')
    const paths = (await readdir(projects, { recursive: true })).filter(path => path.endsWith(`/${sessionId}.jsonl`) || path.endsWith(`\\${sessionId}.jsonl`))
    expect(paths).toHaveLength(1)
    journal = join(projects, paths[0])
    const records = (await readFile(journal, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line))
    const prior = records.findLast(record => record.type === 'assistant' && record.message.content.some((block: { text?: string }) => block.text === initialReply))
    expect(prior).toBeTruthy()
    // Seed the unsigned block that a different reasoning provider can leave in an older response.
    prior.message.content.unshift({ type: 'thinking', thinking: 'Earlier provider reasoning summary.' })
    prior.message.model = 'earlier-reasoning-model'
    const metadata = records.find(record => record.type === 'assistant_metadata' && record.responseUuid === prior.responseUuid)
    if (metadata) metadata.message.model = prior.message.model
    original = `${records.map(record => JSON.stringify(record)).join('\n')}\n`
    await writeFile(journal, original)
  })
  await openManagedConversation(reopened, saved.title, first.spaceId)
  const workRequests = model.exchanges.length
  await sendAcceptanceMessage(reopened, '/compact retain the verified facts', { expectedTarget: first })
  await waitForAcceptanceIdle(reopened, first.conversationId)
  expect(summaryAttempts).toHaveLength(2)
  expect(model.exchanges.slice(workRequests)).toHaveLength(2)
  expect(unsignedReasoning(summaryAttempts[0])).toContain('thinking.signature: Field required')
  expect(unsignedReasoning(summaryAttempts[1])).toBeUndefined()
  for (const request of summaryAttempts) {
    expect(request.protocol).toBe('anthropic')
    expect(request.body.model).toBe(modelId)
    expect(request.lastUserText).toContain('retain the verified facts')
    expect(request.text).toContain(latestConstraint)
    expect(request.text).toContain(initialReply)
    expect(request.text).not.toContain('/compact')
  }
  const checkpointed = await readFile(journal, 'utf8')
  expect(checkpointed.startsWith(original)).toBe(true)
  const records = checkpointed.slice(original.length).trim().split('\n').map(line => JSON.parse(line))
  expect(records.filter(record => record.type === 'compact_checkpoint')).toEqual([expect.objectContaining({ summary: handover })])
  const after = await readAcceptanceConversation(reopened, first.spaceId, first.conversationId)
  expect(after.messages.some(message => message.error)).toBe(false)
  expect(after.messages.filter(message => message.content === initialReply)).toHaveLength(7)

  const continuedWindow = await acceptanceApp.restart()
  await openManagedConversation(continuedWindow, saved.title, first.spaceId)
  await sendAcceptanceMessage(continuedWindow, followUp, { expectedTarget: first })
  await expect(continuedWindow.locator('.message-assistant [data-message-content]').last()).toHaveText(continuedReply)
  await waitForAcceptanceIdle(continuedWindow, first.conversationId)
  expect(continued?.text).toContain(handover)
  expect(continued?.text).toContain(latestConstraint)
  expect(continued && unsignedReasoning(continued)).toBeUndefined()
  expect(unexpected).toEqual([])
  await info.attach('manual-compaction-recovery', { body: JSON.stringify({ summaryAttempts: summaryAttempts.length, originalPreserved: true, committedCheckpoints: 1, continuedAfterRestart: true }), contentType: 'application/json' })
})

async function conversationSessionId(window: Parameters<typeof navigateToChat>[0], target: { spaceId: string; conversationId: string }) {
  return window.evaluate(async ({ spaceId, conversationId }) => {
    const conversation = await (globalThis as unknown as { halo: HaloAPI }).halo.getConversation(spaceId, conversationId)
    return (conversation.data as { sessionId?: string } | undefined)?.sessionId
  }, target)
}

test('a conversation that began with a command resumes after a restart without a recovery notice', acceptance('chat.messages.command-first-restart'), async ({ acceptanceApp, model, window }, info) => {
  test.setTimeout(120000)
  const followUp = 'Start the actual work now.'
  const reply = 'Starting the actual work.'
  const unexpected: number[] = []
  model.respond(request => {
    if (request.lastUserText.includes(followUp)) return { text: reply }
    unexpected.push(request.sequence)
    return { text: 'Unexpected request.' }
  })

  await navigateToChat(window)
  const first = await sendAcceptanceMessage(window, '/compact')
  await waitForAcceptanceIdle(window, first.conversationId)
  expect(model.exchanges).toHaveLength(0)
  const saved = await readAcceptanceConversation(window, first.spaceId, first.conversationId)
  expect(saved.messages.some(message => message.role === 'assistant' && message.content.includes('kept unchanged'))).toBe(true)
  const sessionId = await conversationSessionId(window, first)
  expect(sessionId).toBeTruthy()

  let journals: string[] = []
  const reopened = await acceptanceApp.restart(async profile => {
    const projects = join(profile, 'sdk-state', 'projects')
    const paths = await readdir(projects, { recursive: true }).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error))
    journals = paths.filter(path => path.endsWith(`/${sessionId}.jsonl`) || path.endsWith(`\\${sessionId}.jsonl`))
  })
  expect(journals, 'The command-only session must leave a journal to resume').toHaveLength(1)
  await openManagedConversation(reopened, saved.title, first.spaceId)
  await sendAcceptanceMessage(reopened, followUp, { expectedTarget: first })
  await expect(reopened.locator('.message-assistant [data-message-content]').last()).toHaveText(reply)
  await waitForAcceptanceIdle(reopened, first.conversationId)

  const after = await readAcceptanceConversation(reopened, first.spaceId, first.conversationId)
  expect(after.messages.filter(message => message.content === CONTINUITY_NOTICE_TEXT)).toEqual([])
  expect(after.messages.some(message => message.error)).toBe(false)
  expect(await conversationSessionId(reopened, first)).toBe(sessionId)
  expect(model.exchanges).toHaveLength(1)
  const request = model.exchanges[0].request
  expect(request.lastUserText).toContain(followUp)
  expect(request.text).not.toContain('Historical conversation context')
  expect(request.text).not.toContain('kept unchanged')
  expect(unexpected).toEqual([])
  await info.attach('command-first-restart', { body: JSON.stringify({ sessionId, resumedSameSession: true, continuityNotices: 0, modelRequests: model.exchanges.length }), contentType: 'application/json' })
})

for (const scenario of ['lost-record-restart', 'bounded-record-restart', 'long-record-restart', 'damaged-media-restart'] as const) {
test(`continue a conversation after restart: ${scenario}`, acceptance(`chat.messages.${scenario}`), async ({ acceptanceApp, model, window }, info) => {
  test.setTimeout(120000)
  const opener = 'Remember the code word heron-42.'
  const firstReply = 'Noted: heron-42.'
  const followUp = 'Which code word did I give you?'
  const reply = 'You gave me heron-42.'
  const unexpected: number[] = []
  model.respond(request => {
    if (request.lastUserText.includes(followUp)) return { text: reply }
    if (request.lastUserText.includes(opener)) return { text: firstReply }
    unexpected.push(request.sequence)
    return { text: 'Unexpected request.' }
  })

  await navigateToChat(window)
  const first = await sendAcceptanceMessage(window, opener)
  await expect(window.locator('.message-assistant [data-message-content]').last()).toHaveText(firstReply)
  await waitForAcceptanceIdle(window, first.conversationId)
  const saved = await readAcceptanceConversation(window, first.spaceId, first.conversationId)
  const sessionId = await conversationSessionId(window, first)
  expect(sessionId).toBeTruthy()

  let affected = 0
  let original: { file: string; digest: string } | undefined
  const firstObservation = `First observation: ${opener}`
  const lastObservation = 'Final observation: crane-97.'
  const reopened = await acceptanceApp.restart(async profile => {
    const projects = join(profile, 'sdk-state', 'projects')
    for (const path of await readdir(projects, { recursive: true })) {
      if (path.endsWith(`/${sessionId}.jsonl`) || path.endsWith(`\\${sessionId}.jsonl`)) {
        const file = join(projects, path)
        if (scenario === 'lost-record-restart') {
          await rm(file)
        } else if (scenario === 'damaged-media-restart') {
          const damaged = JSON.stringify({ mediaVersion: 1, type: 'user', uuid: 'broken-image', message: {
            role: 'user', content: [{ type: 'image', source: { type: 'journal_asset', sha256: 'invalid', bytes: 8, media_type: 'image/png' } }]
          } }) + '\n'
          await writeFile(file, damaged)
          original = { file, digest: createHash('sha256').update(damaged).digest('hex') }
        } else {
          const record = (index: number, content: string) => JSON.stringify({
            type: 'user', uuid: `legacy-${index}`, message: { role: 'user', content }
          }) + '\n'
          if (scenario === 'long-record-restart') {
            const observations = Array.from({ length: 4098 }, (_, index) => `Observation ${index}`)
            observations[0] = firstObservation
            observations[observations.length - 1] = lastObservation
            await writeFile(file, observations.map((text, index) => record(index, text)).join(''))
          } else {
            const hash = createHash('sha256')
            function* oversizedRecords() {
              for (let index = 0; index < 3; index++) {
                const line = record(index, `Observation ${index}: `.padEnd(23 * 1024 * 1024, 'x'))
                hash.update(line)
                yield line
              }
            }
            await writeFile(file, oversizedRecords())
            original = { file, digest: hash.digest('hex') }
          }
        }
        affected++
      }
    }
  })
  expect(affected).toBe(1)
  await openManagedConversation(reopened, saved.title, first.spaceId)
  await sendAcceptanceMessage(reopened, followUp, { expectedTarget: first })
  await expect(reopened.locator('.message-assistant [data-message-content]').last()).toHaveText(reply)
  await waitForAcceptanceIdle(reopened, first.conversationId)

  const after = await readAcceptanceConversation(reopened, first.spaceId, first.conversationId)
  const continuityNotices = after.messages.filter(message => message.content === CONTINUITY_NOTICE_TEXT).length
  const resumedSessionId = await conversationSessionId(reopened, first)
  expect(resumedSessionId).toBeTruthy()
  expect(after.messages.some(message => message.error)).toBe(false)
  const request = model.exchanges.at(-1)!.request
  expect(request.lastUserText).toContain(followUp)
  expect(unexpected).toEqual([])
  const notice = reopened.getByText(CONTINUITY_NOTICE_TEXT, { exact: true })
  if (scenario === 'long-record-restart') {
    expect(continuityNotices).toBe(0)
    await expect(notice).toHaveCount(0)
    expect(resumedSessionId).toBe(sessionId)
    expect(request.text).not.toContain('Historical conversation context')
    expect(request.text).toContain(firstObservation)
    expect(request.text).toContain(lastObservation)
  } else {
    expect(continuityNotices).toBe(1)
    await expect(notice).toBeVisible()
    expect(resumedSessionId).not.toBe(sessionId)
    expect(request.text).toContain('Historical conversation context')
    expect(request.text).toContain(opener)
    expect(request.text).toContain(firstReply)
  }
  if (scenario === 'bounded-record-restart' || scenario === 'damaged-media-restart') {
    if (!original) throw new Error('The original journal was not seeded')
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(original.file)) hash.update(chunk)
    expect(hash.digest('hex')).toBe(original.digest)
  }
  await info.attach(scenario, { body: JSON.stringify({ sessionId, resumedSessionId, continuityNotices, modelRequests: model.exchanges.length }), contentType: 'application/json' })
})
}
