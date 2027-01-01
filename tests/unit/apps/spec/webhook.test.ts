import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { WebhookSourceConfigSchema } from '../../../../src/main/apps/spec'

it('requires a signed path and a body field only for correlated webhooks', () => {
  const config = { path: 'review', secret: randomUUID(), unique_key: 'body.ticket_id' }
  expect(WebhookSourceConfigSchema.parse(config)).toEqual(config)
  for (const patch of [{ path: '' }, { secret: '' }, { unique_key: 'headers.ticket' }, { unique_key: 'body..id' }]) {
    expect(WebhookSourceConfigSchema.safeParse({ ...config, ...patch }).success).toBe(false)
  }
  expect(WebhookSourceConfigSchema.parse({})).toEqual({})
  const legacy = { path: config.path, secret: config.secret, correlation_key: 'body.number' }
  expect(() => WebhookSourceConfigSchema.parse(legacy)).toThrow(/Replace correlation_key with unique_key/)
  expect(WebhookSourceConfigSchema.safeParse({ ...legacy, ...config }).success).toBe(false)
})
