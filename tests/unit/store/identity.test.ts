import { beforeEach, describe, expect, it, vi } from 'vitest'

const { manager, getStoreIdentityProvider, getOrganizationModelProviderTypes, serverRequiresIdentity } = vi.hoisted(() => ({
  manager: {
    getOAuthSource: vi.fn(), getOAuthAccessToken: vi.fn(), getOAuthIdentity: vi.fn(),
    startOAuthLogin: vi.fn(), completeOAuthLogin: vi.fn(), connectOrganizationAccount: vi.fn()
  },
  getStoreIdentityProvider: vi.fn(), getOrganizationModelProviderTypes: vi.fn(), serverRequiresIdentity: vi.fn()
}))

vi.mock('../../../src/main/services/ai-sources', () => ({ getAISourceManager: () => manager }))
vi.mock('../../../src/main/foundation/product-config', () => ({ getStoreIdentityProvider, getOrganizationModelProviderTypes }))
vi.mock('../../../src/main/store/backend/capabilities', () => ({ serverRequiresIdentity }))

import { ensureStoreIdentity, getStoreSignInStatus } from '../../../src/main/store/backend/identity'

describe('store OAuth identity', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    getStoreIdentityProvider.mockReturnValue('test-provider')
    getOrganizationModelProviderTypes.mockReturnValue([])
    manager.getOAuthSource.mockReturnValue({ id: 'selected-account' })
    manager.startOAuthLogin.mockResolvedValue({ success: true, data: { state: 'state', loginId: 'owned-login' } })
    manager.completeOAuthLogin.mockResolvedValue({ success: true })
  })

  it('targets the existing identity account and carries authorization ownership on forced sign-in', async () => {
    expect(await ensureStoreIdentity(true)).toBe(true)
    expect(manager.startOAuthLogin).toHaveBeenCalledWith('test-provider', 'selected-account')
    expect(manager.completeOAuthLogin).toHaveBeenCalledWith('test-provider', 'state', 'owned-login')
  })

  it('does not start a login when the selected account has a valid token', async () => {
    manager.getOAuthAccessToken.mockResolvedValue('valid-token')
    expect(await ensureStoreIdentity()).toBe(true)
    expect(manager.startOAuthLogin).not.toHaveBeenCalled()
  })

  it('creates an untargeted login only when no identity account exists', async () => {
    manager.getOAuthSource.mockReturnValue(null)
    expect(await ensureStoreIdentity()).toBe(true)
    expect(manager.startOAuthLogin).toHaveBeenCalledWith('test-provider', undefined)
  })

  it('does not treat an authorization rejection as signed-in', async () => {
    manager.completeOAuthLogin.mockResolvedValue({ success: false, error: 'Wrong account' })
    expect(await ensureStoreIdentity(true)).toBe(false)
  })

  describe('when the identity account comes with the organization sign-in', () => {
    beforeEach(() => {
      getOrganizationModelProviderTypes.mockReturnValue(['test-provider'])
      manager.getOAuthSource.mockReturnValue({ id: 'org', managedBy: 'organization' })
    })

    it('uses its token, whichever way it was signed in', async () => {
      manager.getOAuthAccessToken.mockResolvedValue('organization-token')
      expect(await ensureStoreIdentity()).toBe(true)
      expect(await getStoreSignInStatus()).toBe('signed-in')
      expect(manager.startOAuthLogin).not.toHaveBeenCalled()
    })

    it('signs in through the organization, joining its exchange, and never opens a login of its own', async () => {
      manager.getOAuthAccessToken.mockResolvedValue(null)
      manager.getOAuthSource.mockReturnValue(null)
      manager.connectOrganizationAccount.mockResolvedValue({ success: false, error: 'Sign in with your organization to use this account.' })
      expect(await ensureStoreIdentity()).toBe(false)
      expect(await getStoreSignInStatus()).toBe('organization')
      manager.connectOrganizationAccount.mockResolvedValue({ success: true })
      expect(await ensureStoreIdentity()).toBe(true)
      expect(manager.connectOrganizationAccount).toHaveBeenCalledWith('test-provider')
      expect(manager.startOAuthLogin).not.toHaveBeenCalled()
    })

    it('exchanges a fresh token when the store rejected the current one', async () => {
      manager.connectOrganizationAccount.mockResolvedValue({ success: true })
      expect(await ensureStoreIdentity(true)).toBe(true)
      expect(manager.connectOrganizationAccount).toHaveBeenCalledWith('test-provider')
      manager.connectOrganizationAccount.mockResolvedValue({ success: false, error: 'Sign in with your organization to use this account.' })
      expect(await ensureStoreIdentity(true)).toBe(false)
      expect(manager.startOAuthLogin).not.toHaveBeenCalled()
    })

    it('logs an account signed in with its own login in again with that login when the store rejected it', async () => {
      manager.getOAuthSource.mockReturnValue({ id: 'org', managedBy: 'organization', signedInWith: 'direct' })
      expect(await ensureStoreIdentity(true)).toBe(true)
      expect(manager.startOAuthLogin).toHaveBeenCalledWith('test-provider', 'org')
      expect(manager.connectOrganizationAccount).not.toHaveBeenCalled()
    })
  })
})
