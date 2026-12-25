import { expect, it, vi } from 'vitest'
import { createSavedModelCheck } from '../../../src/main/services/saved-model-check'

const mocks = vi.hoisted(() => ({ credentials: vi.fn(), test: vi.fn() }))
vi.mock('../../../src/main/services/agent', () => ({ getApiCredentialsForSelection: mocks.credentials }))
vi.mock('../../../src/main/services/api-validator.service', () => ({ validateSavedModel: mocks.test }))

it('shares concurrent checks but starts a fresh request on retry and rejects a changed selection', async () => {
  const probe = createSavedModelCheck(() => undefined)
  const source = { sourceId: 'local', model: 'alpha', apiKey: 'fixture' }
  mocks.credentials.mockResolvedValue(source)
  mocks.test.mockResolvedValue(true)
  expect(await Promise.all([probe('a'), probe('b')])).toEqual([true, true])
  expect(mocks.test).toHaveBeenCalledTimes(1)
  expect(mocks.test).toHaveBeenCalledWith(source)
  mocks.test.mockResolvedValueOnce(false)
  expect(await probe('b')).toBe(false)
  expect(mocks.test).toHaveBeenCalledTimes(2)
  mocks.credentials.mockResolvedValueOnce({ ...source, model: 'beta' })
  expect(await probe('b')).toBe(false)
  expect(mocks.test).toHaveBeenCalledTimes(3)
})
