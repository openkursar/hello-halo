import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { profileDatabase } from '../fixtures/acceptance-migration-data'
import { createAutomationToolGate, openAutomationProcess, waitForAutomationResult } from '../fixtures/acceptance-automation'
import { setTheme } from '../fixtures/helpers'
import type { ActivityEntry } from '../../../src/shared/apps/app-types'
import type { HaloAPI } from '../../../src/preload'
import { freePort, installRemoteLoopbackGuard, readRemoteLoopbackGuard } from '../fixtures/acceptance-remote-lifecycle'
import {
  test, expect, acceptance, openAutomation, startAutomation, readAutomationActivity,
  readAutomationRuns, readAutomationTranscript, decisionCard, readDecision, pendingDecisions,
  waitForDecisionQuestion, waitForDecisionCompletion, assertAnsweredCard,
} from '../fixtures/acceptance-decisions'
import { createModelGate, modelTool, type ModelReply, type ModelRequest } from '../fixtures/acceptance-model'

test.setTimeout(180000)

test('two independent decisions resume only their own runs and an answered card cannot submit twice', acceptance('people.decisions.answer-once'), async ({ model, automation, window }, info) => {
  await verifyRouting({ model, automation, window }, info, 'manual')
})

test('a webhook opens independent work during a decision', acceptance('automation.events.decision'), async ({ model, automation, window }, info) => {
  await verifyRouting({ model, automation, window }, info, 'webhook')
})

async function captureDecisionNotice(page: import('@playwright/test').Page, info: import('@playwright/test').TestInfo, label: string, notice: import('@playwright/test').Locator) {
  const original = await page.evaluate(() => ({ width: innerWidth, height: innerHeight, light: document.documentElement.classList.contains('light') }))
  try {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 })
      for (const theme of ['dark', 'light'] as const) {
        await setTheme(page, theme)
        await notice.scrollIntoViewIfNeeded()
        await expect(notice).toBeInViewport()
        expect(await notice.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
        await info.attach(`${label}-${width}-${theme}`, { body: await page.screenshot({ animations: 'disabled' }), contentType: 'image/png' })
      }
    }
  } finally {
    await page.setViewportSize({ width: original.width, height: original.height })
    await setTheme(page, original.light ? 'light' : 'dark')
  }
}

test('a late refusal does not replace another draft or combine their files', {
  annotation: { type: 'acceptance', description: JSON.stringify({
    caseId: 'automation.runs.refused-draft', evidence: 'ui', mode: 'scripted', variant: {},
  }) },
}, async ({ model, automation, window }, info) => {
  const question = 'Which release should we use?'
  model.respond(request => request.toolResults.length ? { text: 'Waiting for a decision.' } : {
    tools: [{ id: 'ask-release', name: request.tools.find(name => name.endsWith('report_to_user'))!, input: { type: 'escalation', message: question } }],
  })
  await openAutomation(window, automation)
  const run = await startAutomation(window, automation.appId)
  const entry = await waitForDecisionQuestion(window, automation.appId, run.runId, question)
  await decisionCard(window, entry.id).getByRole('button', { name: /Independent execution/ }).click()
  const composer = window.getByPlaceholder('Reply to continue this run...', { exact: true })
  await expect(composer).toBeVisible()
  const app = automation.session.app
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('app:inject-run')
    const inputs: unknown[] = []
    ipcMain.handle('app:inject-run', (_event, input) => new Promise(resolve => {
      inputs.push(input)
      Object.assign(globalThis, { inputs, refuseInput: () => resolve({ success: false, error: 'The decision deadline has passed' }) })
    }))
  })
  async function draft(text: string, file: string) {
    const target = join(automation.session.profile, file)
    writeFileSync(target, text)
    await composer.fill(text)
    await window.locator('input[type="file"]').setInputFiles(target)
    await expect(window.getByRole('button', { name: `Remove ${file}`, exact: true })).toBeVisible()
  }
  const first = 'Explain the compatibility risk.'
  const second = 'Check the rollout plan.'
  await draft(first, 'risks.md')
  await composer.press('Enter')
  const inputs = () => app.evaluate(() => Reflect.get(globalThis, 'inputs'))
  await expect.poll(inputs).toMatchObject([{
    runId: run.runId, text: first, references: [{ source: { path: join(automation.session.profile, 'risks.md') } }],
  }])
  await draft(second, 'rollout.md')
  await app.evaluate(() => Reflect.get(globalThis, 'refuseInput')())
  await expect(window.getByRole('alert').filter({ hasText: 'deadline' })).toBeVisible()
  await expect(composer).toHaveValue(second)
  await expect(window.getByRole('button', { name: 'Remove risks.md', exact: true })).toHaveCount(0)
  await expect(window.getByRole('button', { name: 'Remove rollout.md', exact: true })).toBeVisible()
  const preserved = window.locator('details').filter({ hasText: 'Your unsent draft was preserved' })
  await preserved.locator('summary').click()
  await expect(preserved).toContainText(first)
  await expect(preserved).toContainText('risks.md')
  await expect(preserved).not.toContainText('rollout.md')
  await captureDecisionNotice(window, info, 'refused', preserved)
  await preserved.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(composer).toHaveValue(first)
  await expect(window.getByRole('button', { name: 'Remove risks.md', exact: true })).toBeVisible()
  await expect(window.getByRole('button', { name: 'Remove rollout.md', exact: true })).toHaveCount(0)
  await expect(preserved).toContainText(second)
  await expect(preserved).toContainText('rollout.md')
  await expect(preserved).not.toContainText('risks.md')
  expect(await inputs()).toHaveLength(1)
  await composer.press('Enter')
  await expect.poll(inputs).toHaveLength(2)
  expect((await inputs())[1]).toMatchObject({ text: first, references: [{ source: { path: join(automation.session.profile, 'risks.md') } }] })
  await app.evaluate(() => Reflect.get(globalThis, 'refuseInput')())
  await expect(composer).toHaveValue(first)
  await expect(preserved).toContainText(second)
  expect((await readDecision(window, automation.appId, entry.id)).userResponse).toBeUndefined()
})

test('a completed result stays discussable after another question expired', acceptance('automation.runs.completed-discussion'), async ({ model, automation, automationFault, window }) => {
  const question = 'Which source should we use?'
  const answer = 'Use the weekly totals.'
  const followup = 'How did you calculate that?'
  const explanation = 'I added the seven daily figures.'
  const clarification = 'Which days did you include?'
  const detail = 'Monday through Sunday.'
  const interrupted = 'Please verify the daily figures.'
  const hold = createModelGate()
  let attempts = 0
  const appId = automation.appId
  const expired = randomUUID()
  model.respond(request => {
    if (request.lastUserText.includes(clarification)) return { text: detail }
    if (request.lastUserText.includes(interrupted)) {
      attempts++
      return { text: 'Checking the figures.', hold: hold.promise }
    }
    if (request.lastUserText.includes(followup)) return { text: explanation }
    const done = request.lastUserText.includes(answer)
    const id = done ? 'total' : 'source'
    if (request.toolResults.some(result => result.id === id)) return { text: done ? 'Total: 42.' : 'Waiting.' }
    return { tools: [{ id, name: request.tools.find(name => name.endsWith('report_to_user'))!,
      input: { type: done ? 'run_complete' : 'escalation', message: done ? 'Total: 42.' : question } }] }
  })
  await openAutomation(window, automation)
  const run = await startAutomation(window, appId)
  const open = await waitForDecisionQuestion(window, appId, run.runId, question)
  window = await automation.session.restart(profile => {
    const db = new Database(profileDatabase(profile), { fileMustExist: true })
    try {
      db.prepare(`INSERT INTO activity_entries(id, app_id, run_id, type, ts, session_key, content_json)
        VALUES (?, ?, ?, 'escalation', ?, ?, ?)`).run(expired, appId, run.runId, open.ts + 1, run.sessionKey,
        JSON.stringify({ summary: 'Also send the totals?', deadlineAt: Date.now() - 1 }))
    } finally { db.close() }
  })
  await openAutomation(window, automation)
  await expect.poll(async () => (await readDecision(window, appId, expired)).content.resolution?.reason).toBe('expired')
  const card = decisionCard(window, open.id)
  await card.getByRole('textbox', { name: question, exact: true }).fill(answer)
  await card.getByRole('button', { name: 'Submit and continue this work' }).click()
  await waitForDecisionCompletion(window, appId, open)
  await openAutomationProcess(window, appId, run.runId)
  automationFault.rejectInference = true
  try {
    const first = window.getByPlaceholder('Reply to continue this run...')
    await first.fill('Explain the calculation.')
    await first.press('Enter')
    await waitForAutomationResult(window, appId, run.runId, 'error')
    expect(automationFault.rejected).toBeGreaterThan(0)
  } finally { automationFault.rejectInference = false }
  window = await automation.session.restart()
  await openAutomation(window, automation)
  await openAutomationProcess(window, appId, run.runId)
  const composer = window.getByPlaceholder('Reply to continue this run...')
  await composer.fill(followup)
  await composer.press('Enter')
  const reply = window.locator('.message-assistant [data-message-content]').filter({ hasText: explanation })
  await expect(reply.or(window.getByRole('alert').filter({ hasText: 'deadline' }))).toBeVisible({ timeout: 30000 })
  await expect(window.getByRole('alert').filter({ hasText: 'deadline' })).toHaveCount(0)
  await waitForAutomationResult(window, appId, run.runId, 'ok')
  await expect(reply).toBeVisible()
  try {
    await composer.fill(interrupted)
    await composer.press('Enter')
    await expect.poll(() => attempts, { timeout: 30000 }).toBe(1)
    const running = (await readAutomationRuns(window, appId)).find(item => item.runId === run.runId)
    expect(running?.status).toBe('running')
    expect(running?.finishedAt).toBeUndefined()
    const owned = automation.session.app.process()
    expect(owned.kill('SIGKILL')).toBe(true)
    await expect.poll(() => owned.signalCode ?? owned.exitCode).not.toBeNull()
  } finally { hold.release() }
  window = await automation.session.restart()
  await openAutomation(window, automation)
  const stopped = await waitForAutomationResult(window, appId, run.runId, 'error')
  expect(stopped.errorMessage).toMatch(/interrupted/i)
  await openAutomationProcess(window, appId, run.runId)
  const next = window.getByPlaceholder('Reply to continue this run...')
  await next.fill(clarification)
  await next.press('Enter')
  await expect(window.locator('.message-assistant [data-message-content]').filter({ hasText: detail })).toBeVisible({ timeout: 30000 })
  await waitForAutomationResult(window, appId, run.runId, 'ok')
  const saved = await readAutomationTranscript(window, appId, run.runId)
  expect(attempts).toBe(1)
  for (const question of [followup, clarification]) {
    expect(saved.filter(m => m.role === 'user' && m.content.includes(question))).toHaveLength(1)
  }
  expect((await readDecision(window, appId, expired)).userResponse).toBeUndefined()
  expect((await readDecision(window, appId, open.id)).continuation?.attempts).toBe(1)
  expect(await readAutomationRuns(window, appId)).toHaveLength(1)
})

for (const action of ['answer', 'close'] as const) test(`a discussion with an outstanding request: ${action}`,
  acceptance(action === 'answer' ? 'people.decisions.live-result' : 'people.decisions.close-discussion'), async ({ model, automation, window }) => {
  const { appId } = automation
  const gate = createAutomationToolGate(automation.session.profile, 'decision-discussion')
  const question = 'Which route should we use?'
  const discussion = 'Explain the alternatives.'
  const partial = 'Here is my preliminary explanation.'
  const answer = 'Route A'
  const summary = 'The route is now selected.'
  let delivered = false
  let reminders = 0
  model.respond(request => {
    if (request.toolResults.some(tool => tool.id === 'result')) return { text: summary }
    if (request.lastUserText.includes('without calling report_to_user')) {
      reminders++
      return { tools: [modelTool(request, 'report_to_user', { type: 'run_complete', message: summary }, 'result')] }
    }
    const tool = request.toolResults.find(item => item.id === 'discussion')
    if (tool) {
      delivered = !tool.error && tool.text.includes('AUTOMATION_TOOL_RELEASED') && request.text.includes(answer)
      return { text: 'OK' }
    }
    if (request.lastUserText.includes(discussion)) return { text: partial, tools: [modelTool(request, 'Bash', {
      command: gate.command, timeout: 60000, run_in_background: false,
    }, 'discussion')] }
    if (request.toolResults.some(item => item.id === 'question')) return { text: 'Waiting for a decision.' }
    return { tools: [modelTool(request, 'report_to_user', { type: 'escalation', message: question }, 'question')] }
  })
  try {
    await openAutomation(window, automation)
    const run = await startAutomation(window, appId)
    const entry = await waitForDecisionQuestion(window, appId, run.runId, question)
    const ask = await window.evaluate(input => (globalThis as unknown as { halo: HaloAPI }).halo.appInjectRun(input), {
      appId, runId: run.runId, text: discussion,
    })
    expect(ask.success).toBe(true)
    await expect.poll(gate.started, { timeout: 30000 }).toBe(true)
    const card = decisionCard(window, entry.id)
    if (action === 'close') {
      await expect.poll(async () => (await readAutomationTranscript(window, appId, run.runId))
        .some(item => item.role === 'assistant' && item.content.includes(partial))).toBe(true)
      await card.getByRole('button', { name: 'Close this work…', exact: true }).click()
      await card.getByRole('button', { name: 'Close this work', exact: true }).click()
      await expect.poll(async () => (await readDecision(window, appId, entry.id)).content.resolution?.reason).toBe('task_closed')
      gate.release()
      await expect.poll(async () => (await readAutomationRuns(window, appId))[0]?.status).not.toBe('running')
      expect((await readAutomationRuns(window, appId))[0]).toMatchObject({ runId: run.runId, status: 'error' })
      expect((await readDecision(window, appId, entry.id)).userResponse).toBeUndefined()
      expect((await readAutomationActivity(window, appId)).some(item => item.runId === run.runId && item.type === 'run_complete')).toBe(false)
      expect(reminders).toBe(0)
      return
    }
    await card.getByRole('textbox', { name: question, exact: true }).fill(answer)
    await card.getByRole('button', { name: 'Submit and continue this work' }).click()
    await expect.poll(async () => (await readDecision(window, appId, entry.id)).continuation?.status).toBe('running')
    gate.release()
    await waitForDecisionCompletion(window, appId, entry)
    expect(delivered).toBe(true)
    expect(reminders).toBe(1)
    const results = (await readAutomationActivity(window, appId)).filter(item => item.runId === run.runId && item.type === 'run_complete')
    expect(results.map(item => item.content.summary)).toEqual([summary])
    const transcript = await readAutomationTranscript(window, appId, run.runId)
    expect(transcript.filter(item => item.role === 'user' && item.content.includes(answer))).toHaveLength(1)
    expect(await readAutomationRuns(window, appId)).toHaveLength(1)
  } finally { gate.release() }
})

interface DecisionFixtures {
  model: import('../fixtures/acceptance-model').AcceptanceModel
  automation: Parameters<typeof openAutomation>[1]
  window: import('@playwright/test').Page
}

async function verifyRouting({ model, automation, window }: DecisionFixtures, info: import('@playwright/test').TestInfo, source: 'manual' | 'webhook') {
  const order = randomUUID()
  const followup = `Explain the risks without making a decision. ${randomUUID()}`
  const explanation = `The current release has a compatibility risk. ${randomUUID()}`
  const hook = `orders-${randomUUID()}`
  let listening = false
  const tasks = ['alpha', 'beta'].map(label => ({
    label,
    question: `Which release should ${label} use? Reference ${randomUUID()}`,
    answer: `${label} approval ${randomUUID()}`,
    summary: `${label} completed after its own decision ${randomUUID()}`,
    askToolId: `decision-${label}-ask`,
    completionToolId: `decision-${label}-complete`,
    gate: createModelGate(),
  }))
  const entries = new Map<string, ActivityEntry>()
  const savedDecisions = new Map<string, ActivityEntry>()
  const initialRuns = new Map<string, { runId: string; sessionKey: string }>()
  let finalRuns: Awaited<ReturnType<typeof readAutomationRuns>> | undefined
  const observations: Array<{ task: string; sequence: number; ownQuestion: boolean; ownAnswer: boolean; otherQuestion: boolean; otherAnswer: boolean; input: string }> = []
  const reports: Array<{ task: string; sequence: number; successful: boolean }> = []
  const scriptIssues: Array<{ sequence: number; reason: string }> = []
  let launching: typeof tasks[number] | undefined

  function report(request: ModelRequest, task: typeof tasks[number], type: 'escalation' | 'run_complete'): ModelReply {
    const tools = request.tools.filter(name => name === 'report_to_user' || name.endsWith('__report_to_user'))
    if (tools.length !== 1) {
      scriptIssues.push({ sequence: request.sequence, reason: 'The real report tool was not advertised exactly once' })
      return { text: 'The requested reporting tool is unavailable.' }
    }
    return {
      tools: [{ id: type === 'escalation' ? task.askToolId : task.completionToolId, name: tools[0], input: { type, message: type === 'escalation' ? task.question : task.summary } }],
      ...(type === 'run_complete' ? { hold: task.gate.promise } : {}),
    }
  }

  model.respond(request => {
    for (const task of tasks) {
      const receipt = request.toolResults.find(result => result.id === task.completionToolId)
      if (receipt) {
        reports.push({ task: task.label, sequence: request.sequence, successful: !receipt.error && receipt.text.includes('Report saved') })
        return { text: task.summary }
      }
    }
    if (request.lastUserText.includes(followup)) return { text: explanation }
    const answered = tasks.find(task => request.lastUserText.includes(task.answer))
    if (answered) {
      const other = tasks.find(task => task !== answered)!
      observations.push({
        task: answered.label, sequence: request.sequence,
        ownQuestion: request.lastUserText.includes(answered.question), ownAnswer: request.lastUserText.includes(answered.answer),
        otherQuestion: request.lastUserText.includes(other.question), otherAnswer: request.lastUserText.includes(other.answer),
        input: request.lastUserText,
      })
      return report(request, answered, 'run_complete')
    }
    // The runtime may cut a turn after its report result; never invent another question at that boundary.
    if (request.toolResults.some(result => tasks.some(task => task.askToolId === result.id))) return { text: 'Waiting for the owner to answer the saved question.' }
    if (launching) {
      if (source === 'webhook' && launching.label === 'beta' && !request.lastUserText.includes(order)) {
        scriptIssues.push({ sequence: request.sequence, reason: 'Missing webhook order in the independent request' })
      }
      return report(request, launching, 'escalation')
    }
    scriptIssues.push({ sequence: request.sequence, reason: 'A request arrived without its independent launch or decision answer' })
    return { text: 'No decision answer has reached this request.' }
  })

  try {
    const appId = automation.appId
    let port = 0
    if (source === 'webhook') {
      await automation.session.app.evaluate(installRemoteLoopbackGuard)
      port = await freePort()
      const enabled = await window.evaluate(async ({ appId, hook, port }) => {
        const api = (globalThis as unknown as { halo: HaloAPI }).halo
        const updated = await api.appUpdateSpec({ appId, specPatch: { subscriptions: [
          { id: 'orders', source: { type: 'webhook', config: { path: hook } } },
          { id: 'daily', source: { type: 'schedule', config: { every: '24h' } } },
        ] } })
        if (!updated.success) throw new Error(String(updated.error))
        return (await api.enableRemoteAccess(port)).success
      }, { appId, hook, port })
      expect(enabled).toBe(true)
      listening = true
      const bound = await automation.session.app.evaluate(readRemoteLoopbackGuard)
      expect(bound.violations).toEqual([])
      expect(bound.attempts.some(item => item.listening && item.actual?.port === port && item.actual.address === '127.0.0.1')).toBe(true)
    }
    await openAutomation(window, automation)
    for (const task of tasks) {
      launching = task
      let run: Awaited<ReturnType<typeof startAutomation>>
      if (source === 'webhook' && task.label === 'beta') {
        const response = await fetch(`http://127.0.0.1:${port}/hooks/${hook}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ order }),
        })
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({ received: true })
        const events = async () => (await readAutomationRuns(window, appId)).filter(item => item.triggerType === 'event')
        await expect.poll(async () => (await events()).length, { timeout: 30000 }).toBe(1)
        run = (await events())[0]
        expect(run.sessionKey).not.toBe(initialRuns.get('alpha')!.sessionKey)
      } else run = await startAutomation(window, appId)
      const entry = await waitForDecisionQuestion(window, automation.appId, run.runId, task.question)
      entries.set(task.label, entry)
      initialRuns.set(task.label, { runId: run.runId, sessionKey: run.sessionKey })
      launching = undefined
      expect(scriptIssues).toEqual([])
    }
    expect(new Set([...entries.values()].map(entry => entry.id)).size).toBe(2)
    expect(new Set([...entries.values()].map(entry => entry.runId)).size).toBe(2)
    if (source === 'webhook') {
      expect(await window.evaluate(async () => (await (globalThis as unknown as { halo: HaloAPI }).halo.disableRemoteAccess()).success)).toBe(true)
      listening = false
      await decisionCard(window, entries.get('alpha')!.id).getByRole('button', { name: /Independent execution/ }).click()
      const composer = window.getByPlaceholder('Reply to continue this run...', { exact: true })
      await composer.fill(followup)
      await composer.press('Enter')
      const reply = window.locator('.message-assistant [data-message-content]').filter({ hasText: explanation })
      await expect(reply).toBeVisible({ timeout: 30000 })
      await expect(composer).toHaveValue('')
      await captureDecisionNotice(window, info, 'followup', reply)
      const saved = await readAutomationTranscript(window, appId, entries.get('alpha')!.runId)
      expect(saved.filter(item => item.role === 'user' && item.content.includes(followup))).toHaveLength(1)
      expect(saved.filter(item => item.role === 'assistant' && item.content.includes(explanation))).toHaveLength(1)
      expect(await pendingDecisions(window, appId)).toHaveLength(2)
      expect((await readDecision(window, appId, entries.get('alpha')!.id)).userResponse).toBeUndefined()
      window = await automation.session.restart()
      await openAutomation(window, automation)
      expect((await readAutomationRuns(window, appId)).map(run => run.status)).toEqual(['waiting_user', 'waiting_user'])
    }
    expect((await pendingDecisions(window, automation.appId)).map(entry => entry.id).sort()).toEqual([...entries.values()].map(entry => entry.id).sort())
    expect(observations).toEqual([])

    // Answer the later question first so activity order cannot stand in for decision identity.
    for (const task of [...tasks].reverse()) {
      const entry = entries.get(task.label)!
      const other = tasks.find(candidate => candidate !== task)!
      const card = decisionCard(window, entry.id)
      await expect(card.getByRole('textbox', { name: task.question, exact: true })).toBeVisible()
      await card.getByRole('textbox', { name: task.question, exact: true }).fill(task.answer)
      const submit = card.getByRole('button', { name: 'Submit and continue this work', exact: true })
      await expect(submit).toBeEnabled()
      if (task.label === 'beta') await submit.dblclick()
      else await submit.click()
      await assertAnsweredCard(window, entry.id, task.answer)
      await expect.poll(async () => (await readDecision(window, automation.appId, entry.id)).continuation?.status, { timeout: 30000 }).toBe('running')
      const received = await readDecision(window, automation.appId, entry.id)
      savedDecisions.set(task.label, received)
      expect(received.userResponse).toMatchObject({ text: task.answer })
      expect(received.continuation).toMatchObject({ attempts: 1 })
      await expect.poll(() => observations.filter(item => item.task === task.label).length, { timeout: 30000 }).toBe(1)
      expect(observations.find(item => item.task === task.label)).toMatchObject({ ownQuestion: true, ownAnswer: true, otherQuestion: false, otherAnswer: false })
      if (task.label === 'beta') {
        if (source === 'webhook') {
          const schedule = window.getByText(/one run per schedule is kept for later/)
          await expect(schedule).toBeVisible()
          await captureDecisionNotice(window, info, 'schedule', schedule)
        }
        const unanswered = await readDecision(window, automation.appId, entries.get(other.label)!.id)
        expect(unanswered.userResponse).toBeUndefined()
        expect(unanswered.continuation).toBeUndefined()
        expect((await pendingDecisions(window, automation.appId)).map(item => item.id)).toEqual([unanswered.id])
        expect(observations.some(item => item.task === other.label)).toBe(false)
      }
      task.gate.release()
      const completed = await waitForDecisionCompletion(window, automation.appId, entry)
      savedDecisions.set(task.label, completed)
      expect(completed.userResponse).toMatchObject({ text: task.answer })
      const completions = (await readAutomationActivity(window, automation.appId)).filter(item => item.runId === entry.runId && item.type === 'run_complete')
      expect(completions).toHaveLength(1)
      expect(completions[0].content.summary).toBe(task.summary)
      const completion = window.locator(`[id="activity-${completions[0].id}"]`)
      const updates = window.getByRole('button', { name: /^Show \d+ new updates$/ })
      await expect(completion.or(updates).first()).toBeAttached()
      if (await updates.isVisible()) await updates.click()
      await expect(completion).toContainText(task.summary)
      const transcript = await readAutomationTranscript(window, automation.appId, entry.runId)
      expect(transcript.filter(message => message.role === 'user' && message.content.includes(task.answer))).toHaveLength(1)
      expect(transcript.filter(message => message.role === 'assistant' && message.content === task.summary)).toHaveLength(1)
      expect(transcript.some(message => message.content.includes(other.answer))).toBe(false)
      await openAutomation(window, automation)
      await assertAnsweredCard(window, entry.id, task.answer)
      expect((await readDecision(window, automation.appId, entry.id)).continuation).toMatchObject({ status: 'completed', attempts: 1 })
    }

    const runs = finalRuns = await readAutomationRuns(window, automation.appId)
    expect(runs).toHaveLength(2)
    for (const task of tasks) {
      expect(runs.find(run => run.runId === initialRuns.get(task.label)!.runId)).toMatchObject({ ...initialRuns.get(task.label), status: 'ok' })
      expect((await readDecision(window, automation.appId, entries.get(task.label)!.id)).continuation).toMatchObject({ status: 'completed', attempts: 1 })
      expect(reports.filter(item => item.task === task.label)).toEqual([expect.objectContaining({ successful: true })])
    }
    expect(await pendingDecisions(window, automation.appId)).toEqual([])
    expect(observations.map(item => item.task)).toEqual(['beta', 'alpha'])
    expect(scriptIssues).toEqual([])
  } finally {
    for (const task of tasks) task.gate.release()
    if (listening) expect(await window.evaluate(async () => (await (globalThis as unknown as { halo: HaloAPI }).halo.disableRemoteAccess()).success)).toBe(true)
    await info.attach('independent-decision-routing', { body: JSON.stringify({ appId: automation.appId, initialRuns: Object.fromEntries(initialRuns), questions: Object.fromEntries(entries), decisions: Object.fromEntries(savedDecisions), finalRuns, observations, reports, scriptIssues }, null, 2), contentType: 'application/json' })
  }
}
