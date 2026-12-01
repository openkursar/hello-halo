import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { OrganizationAccountsState } from '../../../../src/main/services/ai-sources/organization-accounts'

const manager = vi.hoisted(() => ({
  signInOrganizationAccounts: vi.fn(async () => {}),
  signOutOrganizationAccounts: vi.fn(async () => {}),
}))
vi.mock('../../../../src/main/services/ai-sources/manager', () => ({ getAISourceManager: () => manager }))

function state(
  status: OrganizationAccountsState['status'],
  ready = true,
  personKey = 'person-a',
): OrganizationAccountsState {
  return { status, ...(status === 'active' ? { personKey } : {}), modelReady: { 'halo-cloud': ready } }
}

async function follower() {
  vi.resetModules()
  return (await import('../../../../src/main/services/ai-sources/organization-accounts')).followOrganizationSignIn
}

describe('followOrganizationSignIn', () => {
  beforeEach(() => {
    manager.signInOrganizationAccounts.mockClear()
    manager.signOutOrganizationAccounts.mockClear()
  })

  it('signs the missing accounts in once a restored sign-in is ready, and only once', async () => {
    const follow = await follower()
    follow(state('unsettled'))
    follow(state('active'))
    follow(state('active'))
    expect(manager.signInOrganizationAccounts.mock.calls).toEqual([[false, ['halo-cloud']]])
    expect(manager.signOutOrganizationAccounts).not.toHaveBeenCalled()
  })

  it('signs every account out when the sign-in ends, and in again for the next one', async () => {
    const follow = await follower()
    follow(state('active'))
    follow(state('signed-out'))
    follow(state('signed-out'))
    follow(state('active'))
    expect(manager.signOutOrganizationAccounts).toHaveBeenCalledTimes(1)
    expect(manager.signInOrganizationAccounts.mock.calls).toEqual([[false, ['halo-cloud']], [true, ['halo-cloud']]])
  })

  it('renews every account when a lapsed sign-in is ready again', async () => {
    const follow = await follower()
    follow(state('active'))
    follow(state('active', false))
    follow(state('active'))
    expect(manager.signInOrganizationAccounts.mock.calls).toEqual([[false, ['halo-cloud']], [true, ['halo-cloud']]])
  })

  it('signs every account out when a lapsed sign-in ends', async () => {
    const follow = await follower()
    follow(state('active'))
    follow(state('active', false))
    follow(state('signed-out'))
    expect(manager.signOutOrganizationAccounts).toHaveBeenCalledTimes(1)
  })

  it('clears accounts an earlier run left signed in when it starts signed out', async () => {
    const follow = await follower()
    follow(state('unsettled'))
    follow(state('signed-out'))
    expect(manager.signOutOrganizationAccounts).toHaveBeenCalledTimes(1)
    expect(manager.signInOrganizationAccounts).not.toHaveBeenCalled()
  })

  it('signs the previous person\'s accounts out and the new person\'s in when someone else signs in', async () => {
    const follow = await follower()
    follow(state('active', true, 'person-a'))
    follow(state('unsettled'))
    follow(state('active', true, 'person-b'))
    expect(manager.signOutOrganizationAccounts).toHaveBeenCalledTimes(1)
    expect(manager.signInOrganizationAccounts.mock.calls).toEqual([[false, ['halo-cloud']], [true, ['halo-cloud']]])
  })

  it('follows each account\'s own capability, not whichever one is ready', async () => {
    const follow = await follower()
    follow({ status: 'active', personKey: 'p', modelReady: { 'halo-cloud': false, other: true } })
    follow({ status: 'active', personKey: 'p', modelReady: { 'halo-cloud': true, other: true } })
    expect(manager.signInOrganizationAccounts.mock.calls).toEqual([[false, ['other']], [true, ['halo-cloud']]])
  })

  it('signs every account out the moment a sign-out is asked for', async () => {
    const follow = await follower()
    follow(state('active'))
    follow({ status: 'signed-out', modelReady: { 'halo-cloud': false } })
    expect(manager.signOutOrganizationAccounts).toHaveBeenCalledTimes(1)
  })
})
