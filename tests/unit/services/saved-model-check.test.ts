import { expect, it, vi } from 'vitest'
import { createSavedModelCheck } from '../../../src/main/services/saved-model-check'

const mocks = vi.hoisted(() => ({ credentials: vi.fn(), test: vi.fn() }))
vi.mock('../../../src/main/services/agent', () => ({ getApiCredentialsForSelection: mocks.credentials }))
vi.mock('../../../src/main/services/api-validator.service', () => ({ validateSavedModel: mocks.test }))

it('requires a fresh probe without an owner timestamp and still observes the account cooldown', async () => {
  vi.useFakeTimers()
  try {
    const probe = createSavedModelCheck(() => undefined)
    mocks.credentials.mockResolvedValue({ sourceId: 'local', model: 'alpha' })
    mocks.test.mockClear().mockResolvedValue(true)
    expect(await probe('a', null)).toBe(true)
    expect(await probe('b', null)).toBe(false)
    expect(mocks.test).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(30_001)
    expect(await probe('b', null)).toBe(true)
    expect(mocks.test).toHaveBeenCalledTimes(2)
  } finally {
    mocks.test.mockClear()
    vi.useRealTimers()
  }
})

it('shares checks for the same account, detects a changed key, and never uses a receipt predating a failure', async () => {
  const probe = createSavedModelCheck(() => undefined)
  const source = { sourceId: 'local', model: 'alpha', apiKey: 'fixture' }
  mocks.credentials.mockResolvedValue(source)
  mocks.test.mockResolvedValue(true)
  expect(await Promise.all([probe('a', 1), probe('b', 1)])).toEqual([true, true])
  expect(await probe('b', Date.now() + 1000)).toBe(false)
  expect(mocks.test).toHaveBeenCalledTimes(1)
  mocks.credentials.mockResolvedValue({ ...source, apiKey: 'changed' })
  expect(await probe('a', 1)).toBe(true)
  expect(mocks.test).toHaveBeenCalledTimes(2)
  mocks.credentials.mockResolvedValueOnce({ ...source, model: 'beta' })
  expect(await probe('b', 1)).toBe(false)
})
