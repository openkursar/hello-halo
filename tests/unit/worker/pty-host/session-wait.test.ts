import { afterEach, describe, expect, it, vi } from 'vitest'
import { TerminalSession } from '../../../../src/worker/pty-host/session'

// A line-oriented program with explicit shell markers, no shell startup files.
const program = `
  const input = require('node:readline').createInterface({ input: process.stdin, terminal: false })
  process.stdout.write('ready\\n')
  input.on('line', line => {
    if (line === 'finish') process.stdout.write('final output\\n\\x1b]133;D;7\\x07')
    else if (line === 'exit') process.stdout.write('last error\\n', () => process.exit(3))
    else process.stdout.write('received ' + line + '\\n')
  })`

describe.runIf(process.platform === 'darwin')('interactive wait on a real PTY', () => {
  let session: TerminalSession
  const onScreen = (text: string) => vi.waitFor(() => expect(session.read('screen').content).toContain(text), { interval: 10, timeout: 3000 })
  async function open() {
    session = new TerminalSession({
      owner: 'user', cwd: process.cwd(),
      shell: { file: process.execPath, args: ['-e', program], env: { ELECTRON_RUN_AS_NODE: '1' }, family: 'other' },
    })
    await session.start()
    await onScreen('ready')
  }
  afterEach(() => session.dispose())

  it('yields an active write without replay, wakes a separate observer on shell failure and keeps the PTY usable', async () => {
    await open()
    const write = session.write('write', 'one', 5000)
    await onScreen('received one')
    session.cancelWait('write', 'live-input')
    expect(await write).toMatchObject({ reason: 'live-input', sent: true })
    const wait = session.waitFor('wait', 'never', 5000)
    session.cancelWait('write', 'cancelled')
    session.input('finish\r', false)
    expect(await wait).toMatchObject({ outcome: 'command-complete', exitCode: 7, content: expect.stringContaining('final output') })
    const next = session.waitFor('next', 'received two', 2000)
    session.input('two\r', false)
    expect(await next).toMatchObject({ outcome: 'found' })
    expect(session.search('received one').totalMatches).toBe(1)
  })

  it('recognizes a returning shell prompt without inventing a successful exit', async () => {
    session = new TerminalSession({
      owner: 'user', cwd: process.cwd(),
      shell: { file: '/bin/bash', args: ['--noprofile', '--norc', '-i'], env: { PS1: 'test $ ', HISTFILE: '/dev/null' }, family: 'posix' },
    })
    await session.start()
    await onScreen('test $')
    const running = await session.write('start', 'read reply; false', 2000)
    expect(running.running).toBe(true)
    session.input('return-now\r', false)
    await onScreen('return-now\ntest $')
    expect(await session.waitFor('late', 'success', 2000)).toMatchObject({ outcome: 'prompt' })
    expect(session.state).toBe('running')
  })

  it('notices completion between calls just once and distinguishes it from shell exit', async () => {
    await open()
    expect(await session.write('write', 'start', 1000)).toMatchObject({ running: true })
    session.input('finish\r', false)
    await onScreen('final output')
    expect(await session.waitFor('late', 'missing', 2000)).toMatchObject({ outcome: 'command-complete', exitCode: 7 })
    const final = session.waitFor('last', 'never', 2000)
    session.input('exit\r', false)
    expect(await final).toMatchObject({ outcome: 'exited', exitCode: 3, content: expect.stringContaining('last error') })
  })
})
