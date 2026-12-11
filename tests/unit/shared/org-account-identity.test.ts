import { describe, expect, it } from 'vitest'
import { orgUserIdentity, type OrgAccountRef } from '../../../src/shared/org-account-identity'
import type { OrgSignInState } from '../../../src/shared/types/enterprise-identity'

const active: OrgSignInState = {
  status: 'active',
  name: 'Example Org',
  capabilities: [],
  boundTools: [],
  signingIn: false,
  canUnbindDevice: false,
}
const issued: OrgAccountRef = { user: { uid: 'alice', name: 'Alice Chen' } }

describe('orgUserIdentity', () => {
  it('pairs a sign-in that reports only its login with the name of the account issued for it', () => {
    const state = { ...active, account: { displayName: 'alice', username: 'alice' } }
    expect(orgUserIdentity(state, [issued])).toEqual({ userId: 'alice', userName: 'Alice Chen' })
    expect(orgUserIdentity(state, [])).toEqual({ userId: 'alice' })
  })

  it('leaves the login out when the sign-in reports only a name, whatever stored accounts carry that name', () => {
    const state = { ...active, account: { displayName: 'Same Name' } }
    const previous: OrgAccountRef = { user: { uid: 'previous-user', name: 'Same Name' } }
    const another: OrgAccountRef = { user: { uid: 'another-user', name: 'Same Name' } }
    for (const accounts of [[], [previous], [previous, another], [another, previous]]) {
      expect(orgUserIdentity(state, accounts)).toEqual({ userName: 'Same Name' })
    }
    expect(orgUserIdentity({ ...active, account: { displayName: 'Alice Chen' } }, [issued])).toEqual({ userName: 'Alice Chen' })
    expect(orgUserIdentity(active, [issued])).toEqual({})
  })

  it('never lets a stored account of someone else replace what the sign-in reports', () => {
    const someoneElse: OrgAccountRef = { user: { uid: 'bob', name: 'Bob Li' } }
    expect(orgUserIdentity({ ...active, account: { displayName: 'Alice Chen' } }, [someoneElse])).toEqual({ userName: 'Alice Chen' })
    expect(orgUserIdentity({ ...active, account: { displayName: 'alice', username: 'alice' } }, [someoneElse])).toEqual({ userId: 'alice' })
  })

  it('splits a name that already carries the login', () => {
    const state = { ...active, account: { displayName: 'alice(Alice Chen)', username: 'alice' } }
    expect(orgUserIdentity(state, [])).toEqual({ userId: 'alice', userName: 'Alice Chen' })
    expect(orgUserIdentity({ ...state, account: { displayName: 'alice（Alice Chen）', username: 'alice' } }, [])).toEqual({ userId: 'alice', userName: 'Alice Chen' })
  })

  it('names the account signed in on its own while the organization is signed out, and only then', () => {
    const own: OrgAccountRef = { ...issued, signedInWith: 'direct', accessToken: 'token' }
    expect(orgUserIdentity({ ...active, status: 'signed-out' }, [own])).toEqual({ userId: 'alice', userName: 'Alice Chen' })
    expect(orgUserIdentity({ ...active, status: 'signed-out' }, [issued])).toEqual({})
    expect(orgUserIdentity(null, [])).toEqual({})
  })
})
