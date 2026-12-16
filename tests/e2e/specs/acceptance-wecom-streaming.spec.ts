import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ElectronApplication } from '@playwright/test'
import { acceptance } from '../fixtures/acceptance-app'
import {
  OWNER_ID, expect, guestChannelCard, guestConfiguration, imTranscript, switchByText, test, waitForGuestChannel, waitForImIdle,
} from '../fixtures/acceptance-guest'
import { createModelGate, latestUserInput, modelTool, type ModelRequest } from '../fixtures/acceptance-model'
import type { AcceptanceWecomReply } from '../fixtures/acceptance-wecom'

test.setTimeout(120000)

const MINUTE_MS = 60_000
const CUTOFF_NOTICE = '我还在处理，有新进展会发在这里。'
const QUESTION = 'Check the isolated hand-off records and report the result.'
const NARRATION = 'The first record is checked. I will confirm the final hand-off now.'
const ANSWER = 'The final hand-off is confirmed.'

async function setMainTimeOffset(app: ElectronApplication, offsetMs: number) {
  await app.evaluate((_electron, offset) => {
    const state = globalThis as typeof globalThis & { acceptanceOriginalDateNow?: typeof Date.now }
    if (offset) {
      const now = state.acceptanceOriginalDateNow ??= Date.now
      Date.now = () => now() + offset
    } else if (state.acceptanceOriginalDateNow) {
      Date.now = state.acceptanceOriginalDateNow
      delete state.acceptanceOriginalDateNow
    }
  }, offsetMs)
}

function expectSummaryBefore(reply: AcceptanceWecomReply, operations: string[], words: string) {
  const [summary, ...body] = reply.text.split('\n\n')
  expect(summary.replace(/^_|_$/g, '').split('，').sort()).toEqual([...operations].sort())
  expect(body).toEqual([words])
}

test('an empty model answer closes the stream once and the next question still works',
  acceptance('channels.wecom-streaming.empty-answer'), async ({ acceptanceApp, guestApp, wecom, model, window }) => {
    const card = await guestChannelCard(window, guestApp)
    await switchByText(card, 'Streaming', true)
    await expect.poll(async () => (await guestConfiguration(window, guestApp.instanceId)).streaming).toBe(true)
    await waitForGuestChannel(window, guestApp, wecom)

    const first = `First question ${randomUUID()}`
    const check = `Read the status ${randomUUID()}`
    const next = `Next question ${randomUUID()}`
    const file = join(guestApp.workDir, 'status.txt')
    const marker = randomUUID()
    writeFileSync(file, marker)
    const calls: string[] = []
    model.respond(request => {
      const input = latestUserInput(request)
      if (input.includes(check)) {
        const read = request.toolResults.find(result => result.id === 'status-read')
        if (read) {
          calls.push(read.text.includes(marker) ? 'read once' : 'missing status')
          return { silent: true }
        }
        calls.push(check)
        const name = request.tools.find(tool => tool === 'Read' || tool.endsWith('__Read'))
        if (!name || calls.filter(call => call === check).length > 1) return { text: 'Unexpected read request.' }
        return { text: NARRATION, tools: [{ name, id: 'status-read', input: { file_path: file } }] }
      }
      if (input.includes(next)) {
        calls.push(next)
        return { text: ANSWER }
      }
      if (input.includes(first)) {
        calls.push(first)
        return { silent: true }
      }
      return { text: 'Conversation title' }
    })
    const locale = await acceptanceApp.app.evaluate(({ app }) => app.getLocale())
    const notice = locale.startsWith('zh')
      ? '这次没有生成回答。发条消息即可继续。'
      : 'No answer was produced. Send a message to continue.'
    const before = wecom.replies.length
    for (const [text, contains] of [[first, notice], [check, notice], [next, ANSWER]]) {
      const inbound = await wecom.sendText({ senderId: OWNER_ID, chatId: OWNER_ID, chatType: 'direct', text })
      const final = await wecom.waitForReply({ requestId: inbound.requestId, chatId: OWNER_ID, finished: true, contains })
      expect(final.messageType).toBe('stream')
      expect(final.text.split('\n\n').at(-1)).toBe(contains)
      await waitForImIdle(window, guestApp, OWNER_ID)
    }
    expect(wecom.replies.slice(before).filter(reply => reply.finished)).toHaveLength(3)
    expect(calls).toEqual([first, check, 'read once', next])
  })

test('a WeCom follow-up continues with the first handover when the retained tool exchange prevents reduction',
  acceptance('channels.wecom-streaming.compact-recovery'), async ({ guestApp, wecom, model, window }, info) => {
    const card = await guestChannelCard(window, guestApp)
    await switchByText(card, 'Streaming', true)
    await expect.poll(async () => (await guestConfiguration(window, guestApp.instanceId)).streaming).toBe(true)
    await waitForGuestChannel(window, guestApp, wecom)

    const first = 'Save a detailed draft of the inspection checklist and give it a reference.'
    const previous = 'I saved the checklist under reference cedar-742.'
    const question = 'What was the reference? Do not write the checklist again.'
    const answer = 'The checklist reference is cedar-742.'
    const file = join(guestApp.workDir, 'checklist.txt')
    // A short result keeps its large paired call in the ordinary tail. Adding a handover cannot shrink it.
    const draft = 'Inspect the fixture and record each observation.\n'.repeat(600)
    const handover = `Completed the original checklist. ${'The owner requested a draft, not publication. '.repeat(100)}Keep it private.`
    const summaries: ModelRequest[] = []
    const work: ModelRequest[] = []
    model.respond(request => {
      if (request.lastUserText.includes('Prepare a compact handover for another assistant continuing the same task.')) {
        summaries.push(request)
        return { text: handover }
      }
      const input = latestUserInput(request)
      if (input.includes(question)) {
        work.push(request)
        if (work.length === 1) return { failure: { status: 400, type: 'context_length_exceeded', message: 'Input rejected.' } }
        return { text: answer }
      }
      if (request.toolResults.some(result => result.id === 'save-checklist')) return { text: previous }
      if (input.includes(first)) return { tools: [modelTool(request, 'Write', { file_path: file, content: draft }, 'save-checklist')] }
      return { text: 'Checklist review' }
    })

    const direct = { senderId: OWNER_ID, chatId: OWNER_ID, chatType: 'direct' as const }
    const initial = await wecom.sendText({ ...direct, text: first })
    await wecom.waitForReply({ requestId: initial.requestId, chatId: OWNER_ID, contains: previous })
    await waitForImIdle(window, guestApp, OWNER_ID)
    expect(readFileSync(file, 'utf8')).toBe(draft)
    const before = wecom.replies.length
    const followUp = await wecom.sendText({ ...direct, text: question })
    const final = await wecom.waitForReply({ requestId: followUp.requestId, chatId: OWNER_ID, finished: true })
    await waitForImIdle(window, guestApp, OWNER_ID)
    const replies = wecom.replies.slice(before)
    expect(replies.filter(reply => reply.finished)).toEqual([final])
    expect(final.messageType).toBe('stream')
    expect(final.text.split('\n\n').at(-1)).toBe(answer)
    expect(replies.map(reply => reply.text).join('\n')).not.toMatch(/context[_ ](?:length|window)|compact(?:ion)?|handover|original history|检查点|压缩失败/i)
    const history = await imTranscript(window, guestApp, OWNER_ID)
    expect(history.messages.some(message => message.error)).toBe(false)
    for (const text of [first, previous, question, answer]) expect(history.messages.filter(message => message.content.includes(text))).toHaveLength(1)

    expect(summaries).toHaveLength(1)
    expect(work).toHaveLength(2)
    const [rejected, resumed] = work
    expect(summaries[0].sequence).toBeGreaterThan(rejected.sequence)
    expect(summaries[0].sequence).toBeLessThan(resumed.sequence)
    expect(rejected.toolResults).toMatchObject([{ id: 'save-checklist', error: false }])
    expect(JSON.stringify(summaries[0].messages)).toContain('save-checklist')
    expect(resumed.text).toContain(handover)
    for (const text of [first, previous, question]) expect(resumed.text.split(text)).toHaveLength(2)
    expect(resumed.toolResults).toEqual([])
    expect(JSON.stringify(resumed.messages)).not.toMatch(/save-checklist|Inspect the fixture and record/)
    expect(model.exchanges.flatMap(exchange => exchange.reply?.tools ?? []).map(tool => tool.id)).toEqual(['save-checklist'])
    const [rejectedBytes, resumedBytes] = work.map(request => Buffer.byteLength(JSON.stringify(request.body)))
    expect(resumedBytes).toBeLessThan(rejectedBytes)
    await info.attach('wecom-context-recovery', { body: JSON.stringify({ rejectedBytes, resumedBytes, summaryRequests: summaries.length }), contentType: 'application/json' })
  })

test('an opted-in long WeCom reply closes its stream and sends real work with narration and the answer',
  acceptance('channels.wecom-streaming.continuation'), async ({ acceptanceApp, guestApp, wecom, model, window }) => {
    const card = await guestChannelCard(window, guestApp)
    expect(await switchByText(card, 'Streaming', true), 'Streaming must start off').toBe(false)
    await expect.poll(async () => (await guestConfiguration(window, guestApp.instanceId)).streaming).toBe(true)
    await waitForGuestChannel(window, guestApp, wecom)

    const marker = randomUUID()
    const firstFile = join(guestApp.workDir, 'handoff-initial.txt')
    const lastFile = join(guestApp.workDir, 'handoff-confirmation.txt')
    writeFileSync(firstFile, `initial-record-${marker}\n`)
    writeFileSync(lastFile, `confirmation-record-${marker}\n`)

    const beginWork = createModelGate()
    const checkMissing = createModelGate()
    const narrate = createModelGate()
    const answer = createModelGate()
    const missingTools = new Set<string>()
    const requests: ModelRequest[] = []
    const tool = (request: ModelRequest, name: string, id: string, input: Record<string, unknown>) => {
      const advertised = request.tools.find(tool => tool === name || tool.endsWith(`__${name}`))
      if (!advertised) {
        missingTools.add(name)
        return []
      }
      return [{ id, name: advertised, input }]
    }
    model.respond(async request => {
      if (!latestUserInput(request).includes(QUESTION)) return { text: 'Hand-off verification' }
      requests.push(request)
      const done = (id: string) => request.toolResults.some(result => result.id === id)
      if (done('confirmation-read')) {
        await answer.promise
        return { text: ANSWER }
      }
      if (done('missing-read')) {
        await narrate.promise
        return { text: NARRATION, tools: tool(request, 'Read', 'confirmation-read', { file_path: lastFile }) }
      }
      if (done('initial-command')) {
        await checkMissing.promise
        const tools = tool(request, 'Read', 'missing-read', { file_path: join(guestApp.workDir, 'missing-record.txt') })
        return tools.length ? { tools } : { text: 'The missing-record check was unavailable.' }
      }
      await beginWork.promise
      const tools = [
        ...tool(request, 'Read', 'initial-read', { file_path: firstFile }),
        ...tool(request, 'Bash', 'initial-command', { command: `printf 'command-result-${marker}'`, run_in_background: false }),
      ]
      return tools.length === 2 ? { tools } : { text: 'The local work tools were not available.' }
    })

    const before = wecom.replies.length
    const observed = () => wecom.replies.slice(before)
    const pushes = () => observed().filter(reply => reply.command === 'aibot_send_msg')
    try {
      const inbound = await wecom.sendText({ senderId: OWNER_ID, chatId: OWNER_ID, chatType: 'direct', text: QUESTION })
      const initial = await wecom.waitForReply({ requestId: inbound.requestId, chatId: OWNER_ID, finished: false })
      expect(initial.messageType).toBe('stream')
      expect(initial.streamId).toBeTruthy()
      await expect.poll(() => requests.length).toBe(1)
      expect(observed().every(reply => reply.command === 'aibot_respond_msg' && !reply.finished)).toBe(true)

      // Advance only the isolated main process's wall clock; real tools and provider frames remain in the path.
      await setMainTimeOffset(acceptanceApp.app, 9.5 * MINUTE_MS)
      beginWork.release()
      const cutoff = await wecom.waitForReply({ requestId: inbound.requestId, chatId: OWNER_ID, contains: CUTOFF_NOTICE })
      expect(cutoff).toMatchObject({ command: 'aibot_respond_msg', messageType: 'stream', streamId: initial.streamId })
      await expect.poll(() => requests.length).toBe(2)
      expect([...missingTools]).toEqual([])
      const initialResults = requests[1].toolResults
      expect(initialResults.find(result => result.id === 'initial-read')?.text).toContain(`initial-record-${marker}`)
      expect(initialResults.find(result => result.id === 'initial-command')?.text).toContain(`command-result-${marker}`)
      expect(pushes()).toEqual([])

      await setMainTimeOffset(acceptanceApp.app, 13 * MINUTE_MS)
      checkMissing.release()
      await expect.poll(() => requests.length).toBe(3)
      const failed = requests[2].toolResults.find(result => result.id === 'missing-read')
      expect(failed).toBeDefined()
      expect(failed!.error || /not found|does not exist|no such file/i.test(failed!.text)).toBe(true)
      expect(pushes()).toEqual([])
      narrate.release()
      const progress = await wecom.waitForReply({ chatId: OWNER_ID, after: cutoff.index + 1, contains: NARRATION })
      expect(progress).toMatchObject({ command: 'aibot_send_msg', messageType: 'markdown' })
      expectSummaryBefore(progress, ['读取了 1 个文件', '运行了 1 条命令'], NARRATION)
      await expect.poll(() => requests.length).toBe(4)
      expect(requests[3].toolResults.find(result => result.id === 'confirmation-read')?.text).toContain(`confirmation-record-${marker}`)
      expect(pushes()).toEqual([progress])

      answer.release()
      const final = await wecom.waitForReply({ chatId: OWNER_ID, after: progress.index + 1, contains: ANSWER })
      expect(final).toMatchObject({ command: 'aibot_send_msg', messageType: 'markdown' })
      expectSummaryBefore(final, ['读取了 1 个文件'], ANSWER)
      await waitForImIdle(window, guestApp, OWNER_ID)
      const history = await imTranscript(window, guestApp, OWNER_ID)
      expect(history.messages.filter(message => message.role === 'assistant' && message.content.includes(ANSWER))).toHaveLength(1)
      expect(observed().filter(reply => reply.index > cutoff.index)).toEqual([progress, final])
      expect(observed().filter(reply => reply.text.includes(CUTOFF_NOTICE))).toEqual([cutoff])
      expect(observed().every(reply => reply.chatId === OWNER_ID)).toBe(true)
      expect([progress, final].map(reply => reply.text).join('\n')).not.toMatch(/<think>|任务进行中|missing-record\.txt|(?:initial-record|confirmation-record|command-result)-/)
    } finally {
      beginWork.release()
      checkMissing.release()
      narrate.release()
      answer.release()
      await setMainTimeOffset(acceptanceApp.app, 0)
    }
  })
