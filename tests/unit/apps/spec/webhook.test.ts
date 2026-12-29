import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { WebhookSourceConfigSchema } from '../../../../src/main/apps/spec'

it('requires a signed path and a body field only for correlated webhooks', () => {
  const config = { path: 'review', secret: randomUUID(), correlation_key: 'body.ticket_id' }
  expect(WebhookSourceConfigSchema.parse(config)).toEqual(config)
  for (const patch of [{ path: '' }, { secret: '' }, { correlation_key: 'headers.ticket' }, { correlation_key: 'body..id' }]) {
    expect(WebhookSourceConfigSchema.safeParse({ ...config, ...patch }).success).toBe(false)
  }
  expect(WebhookSourceConfigSchema.parse({})).toEqual({})
})
