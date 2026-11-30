import { describe, expect, it } from 'vitest'
import { joinLabels, orgAccountSignedInDirectly, orgIndicatorView, orgMailboxSetupCapability, orgMailboxUsesClientPassword, orgModelAccountRow, organizationOptionIndex, orgSettingsPlacement, orgSignInCardView } from '../../../src/renderer/components/org-sign-in/org-sign-in-view'
import type { OrgSignInState } from '../../../src/shared/types/enterprise-identity'

const base: OrgSignInState = {
  status: 'active',
  name: 'Example Org',
  capabilities: [
    { id: 'intranet', label: 'Internal systems', status: 'ready' },
    { id: 'mail', label: 'Mail', status: 'expired' },
  ],
  boundTools: [],
  signingIn: false,
  canUnbindDevice: false,
}

describe('orgSignInCardView', () => {
  it('never presents incomplete withdrawal as signed out or as no tool access', () => {
    const state: OrgSignInState = {
      ...base, status: 'signed-out', withdrawalPending: true,
      boundTools: [{ toolId: 'org-tool', capability: 'mail', access: 'maybe-still-valid' }],
    }
    expect(orgSignInCardView(state, false, true)).toMatchObject({
      status: 'withdrawal-pending', notice: 'withdrawal', offerRetry: true, offerSignIn: false,
      tools: [{ access: 'maybe-still-valid' }],
    })
    expect(orgIndicatorView(state, true)).toMatchObject({ notice: 'withdrawal', clickSignsIn: false, offerRetry: true })
    expect(orgSignInCardView({ ...state, withdrawalPending: undefined, boundTools: [] }, false, true).status).toBe('signed-out')
  })

  it('offers recovery for initial read, temporary availability, or issuance failure, but not incompatibility', () => {
    const ready = base.capabilities.map(c => ({ ...c, status: 'ready' as const }))
    expect(orgSignInCardView(null, true, true)).toMatchObject({ available: true, notice: 'read-failed', offerRetry: true })
    expect(orgSignInCardView({ ...base, status: 'unavailable', unavailableReason: 'temporary' }, false, true)).toMatchObject({ notice: 'temporary', offerRetry: true })
    expect(orgSignInCardView({ ...base, status: 'unavailable', unavailableReason: 'incompatible' }, false, true)).toMatchObject({ notice: 'incompatible', offerRetry: false })
    expect(orgSignInCardView({ ...base, capabilities: ready, credentialFailed: true }, false, true)).toMatchObject({ notice: 'issue-failed', offerRetry: true, offerSignIn: false })
  })
})

describe('orgIndicatorView', () => {
  it('hides when the build has no organization sign-in', () => {
    expect(orgIndicatorView({ ...base, status: 'unconfigured' }, true).tone).toBe('hidden')
    expect(orgIndicatorView(null, true).tone).toBe('hidden')
  })

  it('never warns while loading or restoring', () => {
    expect(orgIndicatorView({ ...base, status: 'restoring' }, true).tone).toBe('pending')
    expect(orgIndicatorView({ ...base, status: 'loading' }, true).tone).toBe('pending')
  })

  it('names only the capability that needs signing in again', () => {
    const view = orgIndicatorView(base, true)
    expect(view.tone).toBe('attention')
    expect(view.expired.map(c => c.id)).toEqual(['mail'])
    expect(view.working.map(c => c.id)).toEqual(['intranet'])
    expect(view.clickSignsIn).toBe(false)
  })

  it('signs in on click only when signed out on the desktop', () => {
    expect(orgIndicatorView({ ...base, status: 'signed-out' }, true).clickSignsIn).toBe(true)
    expect(orgIndicatorView({ ...base, status: 'signed-out' }, false).clickSignsIn).toBe(false)
    expect(orgIndicatorView({ ...base, status: 'signed-out', signingIn: true }, true).clickSignsIn).toBe(false)
  })

  it('is quiet when everything works', () => {
    const ready = base.capabilities.map(c => ({ ...c, status: 'ready' as const }))
    expect(orgIndicatorView({ ...base, capabilities: ready }, true).tone).toBe('ok')
  })

  it('stays quiet when some capabilities were simply never obtained', () => {
    const caps = [base.capabilities[0], { id: 'mail', label: 'Mail', status: 'missing' as const }]
    expect(orgIndicatorView({ ...base, capabilities: caps }, true).tone).toBe('ok')
    expect(orgSignInCardView({ ...base, capabilities: caps }, false, true).offerSignIn).toBe(false)
  })

  it('treats all expired like signed out', () => {
    const caps = base.capabilities.map(c => ({ ...c, status: 'expired' as const }))
    const view = orgIndicatorView({ ...base, capabilities: caps }, true)
    expect(view.tone).toBe('attention')
    expect(view.clickSignsIn).toBe(true)
  })

  it('stays muted when the component is unavailable', () => {
    expect(orgIndicatorView({ ...base, status: 'unavailable' }, true).tone).toBe('muted')
  })
})

describe('the sign-in among the AI model accounts', () => {
  const signedOut: OrgSignInState = { ...base, status: 'signed-out', capabilities: base.capabilities.map(c => ({ ...c, status: 'missing' as const })) }

  it('is a login option while signed out on the desktop, and absent from a remote client', () => {
    expect(orgSettingsPlacement(signedOut, false, true, false)).toBe('option')
    expect(orgSettingsPlacement(signedOut, false, false, false)).toBe('none')
  })

  it('is a card once there is anything to show or manage', () => {
    expect(orgSettingsPlacement(base, false, true, false)).toBe('card')
    expect(orgSettingsPlacement({ ...base, status: 'restoring' }, false, true, false)).toBe('card')
    expect(orgSettingsPlacement({ ...base, status: 'unavailable', unavailableReason: 'temporary' }, false, true, false)).toBe('card')
    expect(orgSettingsPlacement({ ...signedOut, withdrawalPending: true }, false, true, false)).toBe('card')
    expect(orgSettingsPlacement(null, true, true, false)).toBe('card')
  })

  it('keeps the model account it brought inside the card, whatever the sign-in state', () => {
    expect(orgSettingsPlacement(signedOut, false, true, true)).toBe('card')
    expect(orgSettingsPlacement(null, false, true, true)).toBe('card')
  })

  it('shows nothing before the first state arrives, so nothing jumps into place', () => {
    expect(orgSettingsPlacement(null, false, true, false)).toBe('none')
    expect(orgSettingsPlacement({ ...base, status: 'loading' }, false, true, false)).toBe('none')
  })

  it('takes the place of the login it stands for', () => {
    type Login = { type: string; organizationSignIn?: true }
    const a: Login = { type: 'a' }
    const cloud: Login = { type: 'cloud', organizationSignIn: true }
    const b: Login = { type: 'b' }
    const all = [a, cloud, b]
    const shown = [a, b]
    expect(organizationOptionIndex(all, shown)).toBe(1)
    expect(organizationOptionIndex([cloud, a], [a])).toBe(0)
    expect(organizationOptionIndex([a, b], [a, b])).toBe(0)
  })

  it('lists capabilities the way the reader speaks', () => {
    expect(joinLabels(['Models', 'Internal systems', 'Mail'], 'en')).toBe('Models, Internal systems, and Mail')
    expect(joinLabels(['模型', '内网系统', '邮件'], 'zh-CN')).toBe('模型、内网系统和邮件')
  })
})

describe('the work mailbox that asks for its own client password', () => {
  const signedIn: OrgSignInState = {
    ...base,
    status: 'active',
    capabilities: [{ id: 'mail', label: 'Mail', status: 'ready' }],
    mailbox: { address: 'ZhangSan@example.com', status: 'refused', capability: 'mail' },
  }
  const saved = { organizationMailbox: { address: 'zhangsan@example.com', username: 'zhangsan', password: '***' } }

  it('needs setting up until a client password is saved for that address', () => {
    expect(orgMailboxSetupCapability(signedIn, {})).toBe('mail')
    expect(orgMailboxUsesClientPassword(signedIn, saved)).toBe(true)
    expect(orgMailboxSetupCapability(signedIn, saved)).toBeUndefined()
    expect(orgMailboxSetupCapability(signedIn, { organizationMailbox: { ...saved.organizationMailbox, address: 'other@example.com' } })).toBe('mail')
    expect(orgMailboxSetupCapability({ ...signedIn, mailbox: { ...signedIn.mailbox!, status: 'ready' } }, {})).toBeUndefined()
  })

  it('turns the composer indicator to attention without offering to sign in again', () => {
    const view = orgIndicatorView(signedIn, true, false, 'mail')
    expect(view.tone).toBe('attention')
    expect(view.clickSignsIn).toBe(false)
    expect(orgIndicatorView(signedIn, true, false).tone).toBe('ok')
  })
})

describe('orgModelAccountRow', () => {
  const state: OrgSignInState = { ...base, modelAccounts: [{ aiSourceType: 'halo-cloud', label: 'Trial models', capability: 'intranet' }] }

  it('lists only a model account the build names, connected once it holds a token', () => {
    expect(orgModelAccountRow(state, { provider: 'halo-cloud', accessToken: 'tok' })).toEqual({ aiSourceType: 'halo-cloud', label: 'Trial models', status: 'ready' })
    expect(orgModelAccountRow(state, { provider: 'halo-cloud', accessToken: '' })).toEqual({ aiSourceType: 'halo-cloud', label: 'Trial models', status: 'not-connected', retry: 'connect' })
    expect(orgModelAccountRow(state, { provider: 'other', accessToken: 'tok' })).toBeUndefined()
    expect(orgModelAccountRow(base, { provider: 'halo-cloud', accessToken: 'tok' })).toBeUndefined()
    expect(orgModelAccountRow(base, undefined)).toBeUndefined()
  })

  it('lists the named account as not connected before a first exchange succeeds', () => {
    expect(orgModelAccountRow(state, undefined)).toEqual({ aiSourceType: 'halo-cloud', label: 'Trial models', status: 'not-connected', retry: 'connect' })
  })

  it('offers a retry only where one can change the status', () => {
    const expired: OrgSignInState = { ...state, capabilities: [{ id: 'intranet', label: 'Internal systems', status: 'expired' }] }
    expect(orgModelAccountRow(state, { provider: 'halo-cloud', accessToken: 'tok' }, true)?.retry).toBeUndefined()
    expect(orgModelAccountRow(state, undefined, false)?.retry).toBe('connect')
    expect(orgModelAccountRow(expired, { provider: 'halo-cloud', accessToken: 'tok' }, true)?.retry).toBe('sign-in')
    expect(orgModelAccountRow(expired, { provider: 'halo-cloud', accessToken: 'tok' }, false)?.retry).toBeUndefined()
    expect(orgModelAccountRow({ ...state, capabilities: [] }, { provider: 'halo-cloud', accessToken: 'tok' }, true)?.retry).toBeUndefined()
  })

  it('follows its capability while that is not ready', () => {
    const expired: OrgSignInState = { ...state, capabilities: [{ id: 'intranet', label: 'Internal systems', status: 'expired' }] }
    expect(orgModelAccountRow(expired, { provider: 'halo-cloud', accessToken: 'tok' })?.status).toBe('expired')
    expect(orgModelAccountRow({ ...state, capabilities: [] }, { provider: 'halo-cloud', accessToken: 'tok' })?.status).toBe('missing')
  })
})

describe('the model account signed in through its own login', () => {
  const signedOut: OrgSignInState = {
    ...base, status: 'signed-out',
    capabilities: base.capabilities.map(c => ({ ...c, status: 'missing' as const })),
    modelAccounts: [{ aiSourceType: 'halo-cloud', label: 'Trial models', capability: 'intranet' }],
  }
  const direct = { provider: 'halo-cloud' as const, accessToken: 'tok', signedInWith: 'direct' as const }

  it('counts only while it holds a token', () => {
    expect(orgAccountSignedInDirectly(direct)).toBe(true)
    expect(orgAccountSignedInDirectly({ ...direct, accessToken: '' })).toBe(false)
    expect(orgAccountSignedInDirectly({ accessToken: 'tok' })).toBe(false)
  })

  it('shows the card signed in without offering the organization\'s sign-in', () => {
    expect(orgSignInCardView(signedOut, false, true, true)).toMatchObject({ signedIn: true, signedInDirectly: true, offerSignIn: false })
    expect(orgSignInCardView(signedOut, false, true, false)).toMatchObject({ signedIn: false, signedInDirectly: false, offerSignIn: true })
    expect(orgSignInCardView({ ...signedOut, status: 'active' }, false, true, true).signedInDirectly).toBe(false)
  })

  it('still signs out only the account while the organization sign-in is unavailable', () => {
    const unavailable: OrgSignInState = { ...signedOut, status: 'unavailable', unavailableReason: 'temporary' }
    expect(orgSignInCardView(unavailable, false, true, true)).toMatchObject({ signedIn: true, signedInDirectly: true, notice: 'temporary' })
  })

  it('keeps the composer indicator quiet and never signs in on click', () => {
    const view = orgIndicatorView(signedOut, true, false, undefined, true)
    expect(view.tone).toBe('ok')
    expect(view.clickSignsIn).toBe(false)
    expect(orgIndicatorView(signedOut, true).tone).toBe('attention')
  })

  it('lists its model account as connected whatever the organization\'s capabilities', () => {
    expect(orgModelAccountRow(signedOut, direct, true)).toEqual({ aiSourceType: 'halo-cloud', label: 'Trial models', status: 'ready' })
    expect(orgModelAccountRow(signedOut, { ...direct, accessToken: '' }, true)?.status).toBe('missing')
  })
})
