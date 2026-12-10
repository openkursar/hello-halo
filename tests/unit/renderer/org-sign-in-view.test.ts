import { describe, expect, it } from 'vitest'
import { joinLabels, orgAccountLabel, orgAccountSignedInDirectly, orgCardAccount, orgFirstModelOffer, orgIndicatorView, orgMailByHandCapability, orgMailboxSetupCapability, orgMailboxUsesClientPassword, orgModelAccountRows, organizationOptionIndex, orgSettingsPlacement, orgSetupEntryView, orgSignInCardView } from '../../../src/renderer/components/org-sign-in/org-sign-in-view'
import type { OrgSignInState } from '../../../src/shared/types/enterprise-identity'
import type { AISource } from '../../../src/renderer/types'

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
    expect(orgIndicatorView(state, true)).toMatchObject({ notice: 'withdrawal', tone: 'attention', offerRetry: true })
    expect(orgSignInCardView({ ...state, withdrawalPending: undefined, boundTools: [] }, false, true).status).toBe('signed-out')
  })

  it.each(['session', 'device'] as const)('keeps recovery for an unconfirmed %s sign-out ahead of stale provider state', pendingSignOut => {
    for (const status of ['signed-out', 'active', 'unavailable'] as const) {
      const state: OrgSignInState = {
        ...base, status, pendingSignOut, unavailableReason: 'incompatible',
        modelAccounts: [{ aiSourceType: 'cloud', label: 'Models', capability: 'mail' }],
      }
      expect(orgSettingsPlacement(state, false, true, false)).toBe('card')
      expect(orgSettingsPlacement(state, false, false, false)).toBe('card')
      expect(orgSignInCardView(state, false, true)).toMatchObject({ notice: 'sign-out-failed', offerRetry: true, offerSignIn: false })
      expect(orgSignInCardView(state, true, false, true)).toMatchObject({ notice: 'sign-out-failed', offerRetry: false, offerSignIn: false })
      expect(orgSetupEntryView(state, false)).toEqual({ kind: 'retry', notice: 'sign-out-failed' })
      expect(orgFirstModelOffer(state, false, true, false)).toBeUndefined()
      expect(orgIndicatorView(state, true).tone).toBe('attention')
      expect(orgSignInCardView({ ...state, withdrawalPending: true }, false, true).notice).toBe('withdrawal')
    }
  })

  it('offers recovery for initial read, temporary availability, or issuance failure, but not incompatibility', () => {
    const ready = base.capabilities.map(c => ({ ...c, status: 'ready' as const }))
    expect(orgSignInCardView(null, true, true)).toMatchObject({ available: true, notice: 'read-failed', offerRetry: true })
    expect(orgSignInCardView({ ...base, status: 'unavailable', unavailableReason: 'temporary' }, false, true)).toMatchObject({ notice: 'temporary', offerRetry: true })
    expect(orgSignInCardView({ ...base, status: 'unavailable', unavailableReason: 'incompatible' }, false, true)).toMatchObject({ notice: 'incompatible', offerRetry: false })
    expect(orgSignInCardView({ ...base, capabilities: ready, credentialFailed: true }, false, true)).toMatchObject({ notice: 'issue-failed', offerRetry: true, offerSignIn: false })
  })
})

describe('orgSetupEntryView', () => {
  const ready = base.capabilities.map(c => ({ ...c, status: 'ready' as const }))
  const expired = base.capabilities.map(c => ({ ...c, status: 'expired' as const }))

  it('keeps the first-run entry in every state, reading it as the settings card does', () => {
    expect(orgSetupEntryView(null, false)).toEqual({ kind: 'checking' })
    expect(orgSetupEntryView({ ...base, status: 'loading' }, false)).toEqual({ kind: 'checking' })
    expect(orgSetupEntryView({ ...base, status: 'restoring' }, false)).toEqual({ kind: 'checking' })
    expect(orgSetupEntryView({ ...base, status: 'signed-out' }, false)).toEqual({ kind: 'sign-in' })
    expect(orgSetupEntryView({ ...base, status: 'signed-out', signingIn: true }, false)).toEqual({ kind: 'signing-in' })
    expect(orgSetupEntryView({ ...base, capabilities: ready, account: { displayName: 'Example Member' } }, false)).toEqual({ kind: 'signed-in', account: 'Example Member' })
    expect(orgSetupEntryView({ ...base, capabilities: ready, credentialFailed: true }, false)).toEqual({ kind: 'signed-in', account: undefined })
    expect(orgSetupEntryView({ ...base, capabilities: expired }, false)).toEqual({ kind: 'sign-in' })
  })

  it('offers Retry where the card does, and the login itself where the sign-in cannot work', () => {
    expect(orgSetupEntryView(null, true)).toEqual({ kind: 'retry', notice: 'read-failed' })
    expect(orgSetupEntryView({ ...base, status: 'signed-out', withdrawalPending: true }, false)).toEqual({ kind: 'retry', notice: 'withdrawal' })
    expect(orgSetupEntryView({ ...base, status: 'unavailable', unavailableReason: 'temporary' }, false)).toEqual({ kind: 'retry', notice: 'temporary' })
    expect(orgSetupEntryView({ ...base, status: 'unavailable', unavailableReason: 'incompatible' }, false)).toEqual({ kind: 'direct' })
    expect(orgSetupEntryView({ ...base, status: 'unconfigured' }, false)).toEqual({ kind: 'direct' })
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
  })

  it('asks for attention while signed out, on the desktop and remotely', () => {
    expect(orgIndicatorView({ ...base, status: 'signed-out' }, true).tone).toBe('attention')
    expect(orgIndicatorView({ ...base, status: 'signed-out' }, false).tone).toBe('attention')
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
    expect(view.nothingWorks).toBe(true)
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
    expect(view.offerSignIn).toBe(false)
    expect(orgIndicatorView(signedIn, true, false).tone).toBe('ok')
  })
})

describe('the model accounts the sign-in lists', () => {
  const state: OrgSignInState = { ...base, modelAccounts: [
    { aiSourceType: 'example-cloud', label: 'Trial models', capability: 'intranet' },
    { aiSourceType: 'other-cloud', label: 'Other models', capability: 'mail' },
  ] }
  const statuses = (value: OrgSignInState, accounts: { provider: string; accessToken: string }[]) =>
    orgModelAccountRows(value, accounts).map(row => [row.aiSourceType, row.status])

  it('lists every account the build names, in its order, each by its own account', () => {
    expect(orgModelAccountRows(state, [{ provider: 'example-cloud', accessToken: 'tok' }])).toEqual([
      { aiSourceType: 'example-cloud', label: 'Trial models', status: 'ready' },
      { aiSourceType: 'other-cloud', label: 'Other models', status: 'expired' },
    ])
    // An account of the second type does not stand in for the first.
    const bothReady = { ...state, capabilities: base.capabilities.map(c => ({ ...c, status: 'ready' as const })) }
    expect(statuses(bothReady, [{ provider: 'other-cloud', accessToken: 'tok' }])).toEqual([['example-cloud', 'not-connected'], ['other-cloud', 'ready']])
    expect(orgModelAccountRows(base, [{ provider: 'example-cloud', accessToken: 'tok' }])).toEqual([])
    expect(orgModelAccountRows(null, [])).toEqual([])
  })

  it('is not connected while its capability is ready and it holds no token yet, with or without an account', () => {
    expect(statuses(state, [])[0]).toEqual(['example-cloud', 'not-connected'])
    expect(statuses(state, [{ provider: 'example-cloud', accessToken: '' }])[0]).toEqual(['example-cloud', 'not-connected'])
  })

  it('follows its capability while that is not ready, whatever token it holds', () => {
    const expired: OrgSignInState = { ...state, capabilities: [{ id: 'intranet', label: 'Internal systems', status: 'expired' }] }
    expect(statuses(expired, [{ provider: 'example-cloud', accessToken: 'tok' }])).toEqual([['example-cloud', 'expired'], ['other-cloud', 'missing']])
  })
})

describe('the model account signed in through its own login', () => {
  const signedOut: OrgSignInState = {
    ...base, status: 'signed-out',
    capabilities: base.capabilities.map(c => ({ ...c, status: 'missing' as const })),
    modelAccounts: [{ aiSourceType: 'cloud', label: 'Trial models', capability: 'intranet' }],
  }
  const direct = { provider: 'cloud' as const, accessToken: 'tok', signedInWith: 'direct' as const }

  it('counts only while it holds a token', () => {
    expect(orgAccountSignedInDirectly(direct)).toBe(true)
    expect(orgAccountSignedInDirectly({ ...direct, accessToken: '' })).toBe(false)
    expect(orgAccountSignedInDirectly({ accessToken: 'tok' })).toBe(false)
  })

  it('shows the card signed in and still offers the organization\'s sign-in while it is signed out', () => {
    expect(orgSignInCardView(signedOut, false, true, true)).toMatchObject({ signedIn: true, signedInDirectly: true, offerSignIn: true })
    expect(orgSignInCardView(signedOut, false, true, false)).toMatchObject({ signedIn: false, signedInDirectly: false, offerSignIn: true })
    expect(orgSignInCardView({ ...signedOut, status: 'active' }, false, true, true).signedInDirectly).toBe(false)
  })

  it('names the directly signed-in account until the organization session is active', () => {
    const accounts = [{ ...direct, id: 'a', user: { uid: 'alice', name: 'Alice' } }] as unknown as AISource[]
    for (const status of ['signed-out', 'loading', 'restoring', 'unavailable'] as const) {
      expect(orgAccountLabel({ ...signedOut, status }, accounts)).toBe('alice(Alice)')
    }
    expect(orgAccountLabel({ ...signedOut, status: 'active' }, accounts)).toBeUndefined()
  })

  it('still signs out only the account while the organization sign-in is unavailable', () => {
    const unavailable: OrgSignInState = { ...signedOut, status: 'unavailable', unavailableReason: 'temporary' }
    expect(orgSignInCardView(unavailable, false, true, true)).toMatchObject({ signedIn: true, signedInDirectly: true, notice: 'temporary' })
  })

  it('keeps the composer indicator quiet', () => {
    const view = orgIndicatorView(signedOut, true, false, undefined, true)
    expect(view.tone).toBe('ok')
    expect(orgIndicatorView(signedOut, true).tone).toBe('attention')
  })

  it('lists its model account as connected whatever the organization\'s capabilities', () => {
    expect(orgModelAccountRows(signedOut, [direct])).toEqual([{ aiSourceType: 'cloud', label: 'Trial models', status: 'ready' }])
    expect(orgModelAccountRows(signedOut, [{ ...direct, accessToken: '' }])[0]?.status).toBe('missing')
  })

  it('stays on the card once the organization sign-in has ended, unlike one the sign-in issued', () => {
    const account = { id: 'org', name: 'Example Org', provider: 'cloud', authType: 'oauth' as const, apiUrl: '', model: 'm', availableModels: [], managedBy: 'organization' as const }
    expect(orgCardAccount(signedOut, { ...account, ...direct })).toMatchObject({ id: 'org' })
    expect(orgCardAccount(signedOut, { ...account, accessToken: 'tok' })).toBeUndefined()
    expect(orgCardAccount({ ...signedOut, status: 'active' }, { ...account, accessToken: 'tok' })).toMatchObject({ id: 'org' })
  })
})

describe('mail a sign-in does not include', () => {
  const caps = (mail: 'ready' | 'missing' | 'expired') => [
    { id: 'intranet', label: 'Internal systems', status: 'ready' as const },
    { id: 'mail', label: 'Mail', status: mail },
  ]

  it('is offered by hand only while signed in without it, and only for the build\'s mail capability', () => {
    expect(orgMailByHandCapability({ ...base, mailCapability: 'mail', capabilities: caps('missing') })).toBe('mail')
    expect(orgMailByHandCapability({ ...base, mailCapability: 'mail', capabilities: caps('ready') })).toBeUndefined()
    expect(orgMailByHandCapability({ ...base, mailCapability: 'mail', capabilities: caps('expired') })).toBeUndefined()
    expect(orgMailByHandCapability({ ...base, capabilities: caps('missing') })).toBeUndefined()
    expect(orgMailByHandCapability({ ...base, status: 'signed-out', mailCapability: 'mail', capabilities: caps('missing') })).toBeUndefined()
    expect(orgMailByHandCapability(null)).toBeUndefined()
  })
})

describe('the first model the sign-in brings', () => {
  const signedOut: OrgSignInState = {
    ...base, status: 'signed-out',
    capabilities: base.capabilities.map(c => ({ ...c, status: 'missing' as const })),
    modelAccounts: [{ aiSourceType: 'cloud', label: 'Trial models', capability: 'intranet' }],
  }

  it('is offered on the desktop to someone with no AI source while signing in is the way', () => {
    expect(orgFirstModelOffer(signedOut, false, true, false)).toMatchObject({ label: 'Trial models' })
    expect(orgFirstModelOffer({ ...signedOut, signingIn: true }, false, true, false)).toMatchObject({ label: 'Trial models' })
  })

  it('is not offered with an AI source, remotely, while checking or failing, once signed in, or without a model account', () => {
    expect(orgFirstModelOffer(signedOut, false, true, true)).toBeUndefined()
    expect(orgFirstModelOffer(signedOut, false, false, false)).toBeUndefined()
    expect(orgFirstModelOffer({ ...signedOut, status: 'restoring' }, false, true, false)).toBeUndefined()
    expect(orgFirstModelOffer(null, true, true, false)).toBeUndefined()
    expect(orgFirstModelOffer({ ...signedOut, status: 'unavailable', unavailableReason: 'temporary' }, false, true, false)).toBeUndefined()
    const ready = base.capabilities.map(c => ({ ...c, status: 'ready' as const }))
    expect(orgFirstModelOffer({ ...signedOut, status: 'active', capabilities: ready }, false, true, false)).toBeUndefined()
    expect(orgFirstModelOffer({ ...signedOut, modelAccounts: undefined }, false, true, false)).toBeUndefined()
  })
})
