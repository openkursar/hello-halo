import { expect, it } from 'vitest'
import { attachRelaySigningKey, issueRelaySession, validRelaySession } from '../../../../src/main/services/remote/relay-session'

it('requires independent browser grants for each pairing, not each reconnect', () => {
  const close = attachRelaySigningKey('first')
  const a = issueRelaySession('test-code')!
  const b = issueRelaySession('test-code')!
  expect(a).not.toEqual(b)
  expect(validRelaySession('test-code', 'test-code')).toBe(false)
  expect(validRelaySession(a, 'changed')).toBe(false)
  const reconnect = attachRelaySigningKey('first')
  close()
  expect(validRelaySession(a, 'test-code')).toBe(true)
  reconnect()
  expect(validRelaySession(b, 'test-code')).toBe(false)
  const stop = attachRelaySigningKey('replacement')
  expect(validRelaySession(a, 'test-code')).toBe(false)
  expect(validRelaySession(b, 'test-code')).toBe(false)
  stop()
})
