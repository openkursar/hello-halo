/**
 * Signing in to the store's identity from the renderer: the store's own
 * sign-in first, and the organization sign-in only where it brings that
 * identity.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const env = vi.hoisted(() => ({
  offered: true,
  ensure: vi.fn(),
  status: vi.fn(),
  signIn: vi.fn(),
}))

vi.mock('../../../src/renderer/api', () => ({ api: { storeEnsureSignedIn: env.ensure, storeGetSignInStatus: env.status } }))
vi.mock('../../../src/renderer/api/enterprise-identity.api', () => ({ orgSignInOffered: () => env.offered }))
vi.mock('../../../src/renderer/stores/org-sign-in.store', () => ({ useOrgSignInStore: { getState: () => ({ signIn: env.signIn }) } }))

import { signInToStore } from '../../../src/renderer/components/store/store-sign-in'

describe('signing in to the store', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    env.offered = true
  })

  it('is done once the store\'s own sign-in holds a token, asking nothing else', async () => {
    env.ensure.mockResolvedValue({ success: true, data: true })
    expect(await signInToStore(true)).toBe(true)
    expect(env.ensure).toHaveBeenCalledWith(true)
    expect(env.status).not.toHaveBeenCalled()
    expect(env.signIn).not.toHaveBeenCalled()
  })

  it('asks nothing more in a build without the organization sign-in', async () => {
    env.offered = false
    env.ensure.mockResolvedValue({ success: true, data: false })
    expect(await signInToStore()).toBe(false)
    expect(env.status).not.toHaveBeenCalled()
    expect(env.signIn).not.toHaveBeenCalled()
  })

  it('stops when the identity does not come with the organization sign-in', async () => {
    env.ensure.mockResolvedValue({ success: true, data: false })
    env.status.mockResolvedValue({ success: true, data: 'available' })
    expect(await signInToStore()).toBe(false)
    expect(env.signIn).not.toHaveBeenCalled()
  })

  it('signs in through the organization, then takes the identity it brought', async () => {
    env.ensure.mockResolvedValueOnce({ success: true, data: false }).mockResolvedValueOnce({ success: true, data: true })
    env.status.mockResolvedValue({ success: true, data: 'organization' })
    env.signIn.mockResolvedValue('succeeded')
    expect(await signInToStore(true)).toBe(true)
    expect(env.ensure).toHaveBeenLastCalledWith()
  })

  it('counts the account\'s own login chosen in the organization window as signed in', async () => {
    env.ensure.mockResolvedValueOnce({ success: true, data: false }).mockResolvedValueOnce({ success: true, data: true })
    env.status.mockResolvedValue({ success: true, data: 'organization' })
    env.signIn.mockResolvedValue({ alternative: 'cloud' })
    expect(await signInToStore()).toBe(true)
  })

  it('stops when the organization sign-in is cancelled', async () => {
    env.ensure.mockResolvedValue({ success: true, data: false })
    env.status.mockResolvedValue({ success: true, data: 'organization' })
    env.signIn.mockResolvedValue('cancelled')
    expect(await signInToStore()).toBe(false)
    expect(env.ensure).toHaveBeenCalledTimes(1)
  })
})
