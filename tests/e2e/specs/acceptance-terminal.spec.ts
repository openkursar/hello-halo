import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import type { HaloAPI } from '../../../src/preload'
import type { Thought } from '../../../src/shared/types/transcript'
import { join } from 'node:path'
import {
  test, expect, acceptance, commandScript, commandWorkspace, openCommandWorkspace,
  commandThoughts, ownedCommandTree, shellQuote, sendAcceptanceMessage, waitForAcceptanceIdle, waitForCommandIdleAfterStop,
} from '../fixtures/acceptance-terminal'
import { modelTool } from '../fixtures/acceptance-model'
import { navigateToChat } from '../fixtures/helpers'

test.setTimeout(90000)

test('a command receives the launch environment and a workspace path containing spaces', acceptance('terminal.environment.user-vars'), async ({ acceptanceApp, commandEnvironment, model, window }) => {
  const space = await commandWorkspace(window, acceptanceApp.profile, 'Quoted workspace')
  const file = join(space.workingDir, 'command-environment.json')
  const multiline = 'first line\nPATH=/usr/bin:/bin\nSNAPSHOT_NOT_A_KEY=fixture\nUnicode: λ\n'
  const command = commandScript(acceptanceApp.profile, 'report-environment', `const fs=require('node:fs');const value={cwd:process.cwd(),marker:process.env[${JSON.stringify(commandEnvironment.name)}],multiline:process.env.ACCEPTANCE_MULTILINE,path:process.env.PATH,unexpected:process.env.SNAPSHOT_NOT_A_KEY??null};fs.writeFileSync('command-environment.json',JSON.stringify(value));process.stdout.write(JSON.stringify(value));`)
  let environmentResults: string[] = []
  model.respond(request => {
    const first = request.toolResults.find(result => result.id === 'environment-command')
    if (!first) return { tools: [modelTool(request, 'Bash', { command: `export ACCEPTANCE_MULTILINE=${shellQuote(multiline)}\n${command}`, run_in_background: false }, 'environment-command')] }
    const next = request.toolResults.find(result => result.id === 'retained-environment-command')
    if (!next) return { tools: [modelTool(request, 'Bash', { command, run_in_background: false }, 'retained-environment-command')] }
    environmentResults = [first.text, next.text]
    return { text: `The command received the workspace and marker: ${commandEnvironment.value}` }
  })
  await openCommandWorkspace(window, space)
  const turn = await sendAcceptanceMessage(window, 'Inspect the selected workspace and the non-secret launch marker.')
  expect(turn.spaceId).toBe(space.id)
  await expect(window.locator('.message-assistant').last()).toContainText(commandEnvironment.value)
  await waitForAcceptanceIdle(window, turn.conversationId)
  expect(environmentResults).toHaveLength(2)
  const [initial, observed] = environmentResults.map(text => JSON.parse(text))
  expect(initial.path.length).toBeGreaterThan(0)
  expect(realpathSync(observed.cwd)).toBe(realpathSync(space.workingDir))
  expect(observed.marker).toBe(commandEnvironment.value)
  expect(observed.path).toBe(initial.path)
  expect(observed.multiline).toBe(multiline)
  expect(observed.unexpected).toBeNull()
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(observed)
  const thoughts = await commandThoughts(window, turn.spaceId, turn.conversationId)
  expect(thoughts).toHaveLength(2)
  expect(thoughts.every(thought => thought.toolResult?.isError === false)).toBe(true)
})

test('a follow-up wakes the background wait and the same command finishes once', acceptance('terminal.commands.background-wake'), async ({ acceptanceApp, model, window }) => {
  const receipt = join(acceptanceApp.profile, 'started'), release = join(acceptanceApp.profile, 'release')
  const followUp = `Report progress now: ${randomUUID()}`
  const command = commandScript(acceptanceApp.profile, 'background', `
    const fs = require('node:fs')
    process.stdout.write('IN_PROGRESS ' + process.pid + '\\n', () => fs.appendFileSync(${JSON.stringify(receipt)}, String(process.pid) + '\\n'))
    const timer = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(release)})) return
      clearInterval(timer); process.stdout.write('RELEASED ' + process.pid + '\\n')
    }, 50)
    setTimeout(() => process.exit(2), 45000).unref()`)
  const observations: Array<{ input: string; result: string }> = []
  model.respond(request => {
    const launch = request.toolResults.find(result => result.id === 'launch')
    if (!launch) return { tools: [modelTool(request, 'Bash', { command, run_in_background: true }, 'launch')] }
    const taskId = /Background task ID: ([\w-]+)/.exec(launch.text)?.[1]
    if (!taskId) return { text: 'No background task receipt.' }
    const id = observations.length ? 'finish' : 'progress'
    const result = request.toolResults.find(item => item.id === id)
    if (!result) return { tools: [modelTool(request, 'TaskOutput', { task_id: taskId, timeout: 60000 }, id)] }
    observations.push({ input: request.text, result: result.text })
    return { text: id === 'progress' ? 'Received the progress check.' : 'Collected the final result.' }
  })
  await navigateToChat(window)
  const turn = await sendAcceptanceMessage(window, 'Run this command in the background and wait for it.')
  try {
    await expect.poll(() => existsSync(receipt)).toBe(true)
    await expect.poll(() => window.evaluate(async id => {
      const state = await (globalThis as unknown as { halo: HaloAPI }).halo.getSessionState(id)
      return (state.data as { thoughts: Thought[] }).thoughts.some(item => item.toolName === 'TaskOutput' && !item.toolResult)
    }, turn.conversationId)).toBe(true)
    await window.locator('textarea').first().fill(followUp)
    await window.locator('[data-onboarding="send-button"]').click()
    await expect(window.locator('.message-assistant').last()).toContainText('Received the progress check.', { timeout: 10000 })
    await waitForAcceptanceIdle(window, turn.conversationId)
    expect(observations[0].input.split(followUp)).toHaveLength(2)
    const first = JSON.parse(observations[0].result).task
    expect(first.status).toBe('running')
    const pid = readFileSync(receipt, 'utf8').trim()
    expect(pid).toMatch(/^\d+$/)
    expect(first.result).toContain(`IN_PROGRESS ${pid}\n`)
    writeFileSync(release, 'finish')
    const next = await sendAcceptanceMessage(window, 'Collect the result of the same command.')
    expect(next.conversationId).toBe(turn.conversationId)
    await expect(window.locator('.message-assistant').last()).toContainText('Collected the final result.')
    await waitForAcceptanceIdle(window, turn.conversationId)
    const final = JSON.parse(observations[1].result).task
    expect(final).toMatchObject({ task_id: first.task_id, status: 'completed', exit_code: 0 })
    expect(final.result).toContain(`RELEASED ${pid}\n`)
    expect(readFileSync(receipt, 'utf8')).toBe(`${pid}\n`)
    expect((await window.evaluate(() => (globalThis as unknown as { halo: HaloAPI }).halo.listTerminals())).data).toEqual([])
  } finally { writeFileSync(release, 'cleanup') }
})

test('commands in two workspaces write only to their selected project', acceptance('terminal.commands.workspace-isolation'), async ({ acceptanceApp, model, window }) => {
  const first = await commandWorkspace(window, acceptanceApp.profile, 'First command')
  const second = await commandWorkspace(window, acceptanceApp.profile, 'Second command')
  const commands = new Map([first, second].map(space => [space.id, commandScript(acceptanceApp.profile, space.id, `const fs=require('node:fs');const value={cwd:process.cwd(),owner:${JSON.stringify(space.id)}};fs.writeFileSync('owned-output.json',JSON.stringify(value));process.stdout.write(JSON.stringify(value));`)]))
  let selected = first
  model.respond(request => {
    const id = `workspace-command-${selected.id}`
    const result = request.toolResults.find(result => result.id === id)
    if (!result) return { tools: [modelTool(request, 'Bash', { command: commands.get(selected.id)!, run_in_background: false }, id)] }
    const output = JSON.parse(result.text)
    expect(realpathSync(output.cwd)).toBe(realpathSync(selected.workingDir))
    expect(output.owner).toBe(selected.id)
    return { text: `The output belongs to workspace ${output.owner}.` }
  })
  let firstConversation = ''
  for (const space of [first, second]) {
    selected = space
    await openCommandWorkspace(window, space)
    const turn = await sendAcceptanceMessage(window, `Write the workspace marker for ${space.name}.`)
    expect(turn.spaceId).toBe(space.id)
    await expect(window.locator('.message-assistant').last()).toContainText(space.id)
    await waitForAcceptanceIdle(window, turn.conversationId)
    if (space === first) {
      firstConversation = turn.conversationId
      expect(existsSync(join(second.workingDir, 'owned-output.json'))).toBe(false)
    } else expect(turn.conversationId).not.toBe(firstConversation)
    expect(JSON.parse(readFileSync(join(space.workingDir, 'owned-output.json'), 'utf8')).owner).toBe(space.id)
  }
  expect(JSON.parse(readFileSync(join(first.workingDir, 'owned-output.json'), 'utf8')).owner).toBe(first.id)
})

test('exported shell state survives the next command in its resident session but not a new conversation', acceptance('terminal.commands.session-environment'), async ({ acceptanceApp, model, window }) => {
  const space = await commandWorkspace(window, acceptanceApp.profile, 'Session command')
  const nested = join(space.workingDir, 'selected subdirectory')
  mkdirSync(nested)
  const name = `ACCEPTANCE_SESSION_${randomUUID().replaceAll('-', '')}`
  const value = randomUUID()
  const inspect = commandScript(acceptanceApp.profile, 'inspect-session', `process.stdout.write(JSON.stringify({cwd:process.cwd(),marker:process.env[${JSON.stringify(name)}]??null}));`)
  let fresh = false
  model.respond(request => {
    const inspection = request.toolResults.find(result => result.id === (fresh ? 'fresh-session-command' : 'retained-session-command'))
    if (inspection) {
      const observed = JSON.parse(inspection.text)
      expect(realpathSync(observed.cwd)).toBe(realpathSync(fresh ? space.workingDir : nested))
      expect(observed.marker).toBe(fresh ? null : value)
      return { text: fresh ? 'The new conversation has its own command environment.' : `The resident session retained ${value}.` }
    }
    if (fresh) return { tools: [modelTool(request, 'Bash', { command: inspect, run_in_background: false }, 'fresh-session-command')] }
    if (request.toolResults.some(result => result.id === 'set-session-command')) return { tools: [modelTool(request, 'Bash', { command: inspect, run_in_background: false }, 'retained-session-command')] }
    return { tools: [modelTool(request, 'Bash', { command: `export ${name}=${shellQuote(value)}\ncd ${shellQuote(nested)}`, run_in_background: false }, 'set-session-command')] }
  })
  await openCommandWorkspace(window, space)
  const first = await sendAcceptanceMessage(window, 'Set a temporary shell variable, change directory and inspect them in the next command.')
  await expect(window.locator('.message-assistant').last()).toContainText(value)
  await waitForAcceptanceIdle(window, first.conversationId)
  expect(await commandThoughts(window, first.spaceId, first.conversationId)).toHaveLength(2)
  fresh = true
  await window.getByRole('button', { name: 'New', exact: true }).first().click()
  await expect(window.locator('.message-assistant')).toHaveCount(0)
  await expect(window.locator('textarea').first()).toHaveValue('')
  const next = await sendAcceptanceMessage(window, 'Inspect the independent environment in this new conversation.')
  expect(next.conversationId).not.toBe(first.conversationId)
  await expect(window.locator('.message-assistant').last()).toContainText('The new conversation has its own command environment.')
  await waitForAcceptanceIdle(window, next.conversationId)
})

test('a missing executable returns a real failure and the next command can recover', acceptance('terminal.commands.missing-command'), async ({ acceptanceApp, model, window }) => {
  const missing = `acceptance-command-that-does-not-exist-${randomUUID()}`
  const recovered = randomUUID()
  const command = commandScript(acceptanceApp.profile, 'recover-command', `process.stdout.write(${JSON.stringify(recovered)});`)
  model.respond(request => {
    const recovering = request.text.includes('Run the available command instead.')
    const id = recovering ? 'available-command' : 'missing-command'
    const result = request.toolResults.find(result => result.id === id)
    if (!result) return { tools: [modelTool(request, 'Bash', { command: recovering ? command : missing, run_in_background: false }, id)] }
    if (recovering) {
      expect(result.text).toContain(recovered)
      return { text: `The available command completed: ${result.text}` }
    }
    expect(result.text).toContain(missing)
    expect(result.text).toContain('Command exited with code 127')
    return { text: `The requested command could not run. ${result.text}` }
  })
  await navigateToChat(window)
  const failed = await sendAcceptanceMessage(window, `Run the unavailable command ${missing}.`)
  await expect(window.locator('.message-assistant').last()).toContainText('Command exited with code 127')
  await waitForAcceptanceIdle(window, failed.conversationId)
  const failure = (await commandThoughts(window, failed.spaceId, failed.conversationId))[0]
  expect(failure.toolResult).toMatchObject({ isError: true, output: expect.stringContaining(missing) })
  const next = await sendAcceptanceMessage(window, 'Run the available command instead.')
  expect(next.conversationId).toBe(failed.conversationId)
  await expect(window.locator('.message-assistant').last()).toContainText(recovered)
  await waitForAcceptanceIdle(window, next.conversationId)
  expect((await commandThoughts(window, next.spaceId, next.conversationId))[0].toolResult?.isError).toBe(false)
})

test('nonzero command exit retains stdout, stderr and the failed tool result', acceptance('terminal.commands.nonzero-exit'), async ({ acceptanceApp, model, window }) => {
  const stdout = `partial-output-${randomUUID()}`, stderr = `failure-detail-${randomUUID()}`
  const command = commandScript(acceptanceApp.profile, 'nonzero-command', `process.stdout.write(${JSON.stringify(stdout)});process.stderr.write(${JSON.stringify(stderr)});process.exitCode=7;`)
  model.respond(request => {
    const result = request.toolResults.find(result => result.id === 'nonzero-command')
    if (!result) return { tools: [modelTool(request, 'Bash', { command, run_in_background: false }, 'nonzero-command')] }
    expect(result.text).toContain('Command exited with code 7')
    expect(result.text).toContain(stdout)
    expect(result.text).toContain(stderr)
    return { text: `The command did not complete successfully. ${result.text}` }
  })
  await navigateToChat(window)
  const turn = await sendAcceptanceMessage(window, 'Run the fixture that reports partial output and fails.')
  const message = window.locator('.message-assistant').last()
  await expect(message).toContainText(stdout)
  await expect(message).toContainText(stderr)
  await expect(message).toContainText('Command exited with code 7')
  await waitForAcceptanceIdle(window, turn.conversationId)
  const result = (await commandThoughts(window, turn.spaceId, turn.conversationId))[0].toolResult
  expect(result).toMatchObject({ isError: true, output: expect.stringContaining('Command exited with code 7') })
  expect(result?.output).toContain(stdout)
  expect(result?.output).toContain(stderr)
})

test('stopping command work terminates its owned parent and child before the next turn', acceptance('terminal.commands.cancel-tree'), async ({ acceptanceApp, model, window }) => {
  test.skip(process.platform !== 'darwin', 'This process-tree receipt check is defined for the macOS host only')
  const owned = ownedCommandTree(acceptanceApp.profile)
  const recovery = randomUUID()
  const command = commandScript(acceptanceApp.profile, 'after-cancel', `process.stdout.write(${JSON.stringify(recovery)});`)
  model.respond(request => {
    if (request.text.includes('Run after cancellation.')) {
      const result = request.toolResults.find(result => result.id === 'after-cancel-command')
      if (!result) return { tools: [modelTool(request, 'Bash', { command, run_in_background: false }, 'after-cancel-command')] }
      expect(result.text).toContain(recovery)
      return { text: `The new command completed after cancellation: ${result.text}` }
    }
    return { tools: [modelTool(request, 'Bash', { command: owned.command, timeout: 60000, run_in_background: false }, 'cancel-owned-command')] }
  })
  try {
    await navigateToChat(window)
    const turn = await sendAcceptanceMessage(window, 'Run the owned long command until I stop it.')
    await expect.poll(owned.receiptCount).toBe(2)
    await expect.poll(owned.running).toHaveLength(2)
    await window.getByTitle('Stop generation (Esc)', { exact: true }).click()
    await expect.poll(owned.running, { timeout: 15000 }).toEqual([])
    await waitForCommandIdleAfterStop(window, { conversationId: turn.conversationId, spaceId: turn.spaceId })
    const next = await sendAcceptanceMessage(window, 'Run after cancellation.')
    expect(next.conversationId).toBe(turn.conversationId)
    await expect(window.locator('.message-assistant').last()).toContainText(recovery)
    await waitForCommandIdleAfterStop(window, { conversationId: turn.conversationId, spaceId: turn.spaceId })
    expect(owned.running()).toEqual([])
  } finally { owned.cleanup() }
})
