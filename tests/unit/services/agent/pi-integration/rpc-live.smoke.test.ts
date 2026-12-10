/**
 * LIVE smoke test — drives the real local pi binary through the real transport
 * (PiRpcClient over stdio) and the real PiSession turn machinery. Gated behind
 * PI_LIVE=1 so CI/hermetic runs never touch the machine's pi install.
 */
import { describe, expect, it } from 'vitest'
import { PiSession } from '../../../../../src/main/services/agent/pi/session-adapter'
import { createPiRpcClient } from '../../../../../src/main/services/agent/pi/transport'
import { resolvePiExecutable } from '../../../../../src/main/services/agent/pi/resolve'

const LIVE = process.env.PI_LIVE === '1'

describe.skipIf(!LIVE)('pi adapter — live RPC smoke (real local pi)', () => {
  it('runs a full turn: prompt → stream events → agent_settled → result frame', async () => {
    const executable = resolvePiExecutable()
    expect(executable).toBeTruthy()

    const session = await PiSession.create({
      cwd: process.cwd(),
      command: executable!,
      // No --provider/--model: the user's own pi default model and login apply,
      // which is exactly the production "use the local install" experience.
      args: ['--mode', 'rpc', '--thinking', 'off', '--approve'],
      env: { ...process.env } as Record<string, string>,
      clientFactory: (launch: any) => createPiRpcClient({ launch }),
    })

    try {
      const collected: any[] = []
      const reading = (async () => {
        for await (const frame of session.stream()) {
          collected.push(frame)
          if (frame?.type === 'result') break
        }
      })()

      session.send('Reply with exactly the token PONG and nothing else.')
      await reading

      expect(collected[0]).toMatchObject({ type: 'system', subtype: 'init' })
      const streamedText = collected
        .filter((f) => f.event?.type === 'content_block_delta')
        .map((f) => f.event.delta?.text ?? '')
        .join('')
      const result = collected.at(-1)
      expect(result).toMatchObject({ type: 'result', subtype: 'success', is_error: false })
      expect((result.result + streamedText).toUpperCase()).toContain('PONG')
      expect(result.usage?.output_tokens ?? streamedText.length).toBeGreaterThan(0)
    } finally {
      await session.close()
    }
  }, 60_000)
})
