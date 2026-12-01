/**
 * First run with an organization sign-in: the preferences screen stays as in
 * a build without it, and the model choice keeps the build's order with the
 * sign-in in the slot of the login it stands for, whatever its state. Signing
 * in there, or choosing a sign-in already restored, enters the app; a model
 * that has not arrived yet counts as "configure later" without overwriting
 * the account that comes with the sign-in.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'

const env = vi.hoisted(() => ({
  runner: null as any,
  config: { isFirstLaunch: true, aiSources: { version: 2, currentId: null, sources: [] } } as Record<string, unknown>,
  org: {} as Record<string, any>,
  electron: true,
  offered: true,
}))
const api = vi.hoisted(() => ({ getConfig: vi.fn(), setConfig: vi.fn(), authGetProviders: vi.fn(), openExternal: vi.fn() }))
const enterApp = vi.hoisted(() => vi.fn(async () => {}))
const refreshConfig = vi.hoisted(() => vi.fn(async () => {}))

vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (initial: unknown) => env.runner.state(initial),
  useEffect: (effect: () => void | (() => void), deps?: unknown[]) => env.runner.effect(effect, deps),
  useMemo: (factory: () => unknown) => factory(),
}))
vi.mock('../../../src/renderer/i18n', () => ({
  useTranslation: () => ({ t: (text: string) => text }),
  getCurrentLanguage: () => 'en',
  SUPPORTED_LOCALES: { en: 'English' },
}))
vi.mock('../../../src/renderer/hooks/useLanguagePicker', () => ({ useLanguagePicker: () => ['en', vi.fn()] }))
vi.mock('../../../src/renderer/hooks/useOAuthLogin', () => ({ useOAuthLogin: () => ({ login: null }) }))
vi.mock('../../../src/renderer/api', () => ({ api }))
vi.mock('../../../src/renderer/api/transport', () => ({ isElectron: () => env.electron }))
vi.mock('../../../src/renderer/api/enterprise-identity.api', () => ({ orgSignInOffered: () => env.offered }))
vi.mock('../../../src/renderer/stores/app.store', () => {
  const store = () => ({ enterApp, setConfig: vi.fn(), refreshConfig, config: env.config })
  return { useAppStore: Object.assign((select?: (s: unknown) => unknown) => select ? select(store()) : store(), { getState: store }) }
})
vi.mock('../../../src/renderer/stores/org-sign-in.store', () => ({
  useOrgSignInStore: Object.assign((select?: (s: unknown) => unknown) => select ? select(env.org) : env.org, { getState: () => env.org }),
}))
vi.mock('../../../src/renderer/components/icons/BrandIcons', () => ({ getProviderIcon: () => () => null }))
vi.mock('../../../src/renderer/components/icons/ProviderIconTile', () => ({ ProviderIconTile: () => null }))
vi.mock('../../../src/renderer/components/brand/HaloLogo', () => ({ HaloLogo: () => null }))

const { SetupPage } = await import('../../../src/renderer/pages/SetupPage')
const { PreferencesStep } = await import('../../../src/renderer/components/setup/PreferencesStep')
const { LoginSelector } = await import('../../../src/renderer/components/setup/LoginSelector')
const { ChevronRight } = await import('lucide-react')

class ComponentRunner {
  values: unknown[] = []
  effects = new Map<number, unknown[] | undefined>()
  pending: (() => void)[] = []
  index = 0
  state(initial: unknown) {
    const index = this.index++
    if (!(index in this.values)) this.values[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial
    return [this.values[index], (update: unknown) => {
      this.values[index] = typeof update === 'function' ? (update as (value: unknown) => unknown)(this.values[index]) : update
    }]
  }
  effect(callback: () => void | (() => void), deps?: unknown[]) {
    const index = this.index++
    const previous = this.effects.get(index)
    if (this.effects.has(index) && deps && previous && deps.every((dep, i) => dep === previous[i])) return
    this.effects.set(index, deps)
    this.pending.push(() => { callback() })
  }
  render(component: () => unknown) {
    this.index = 0
    env.runner = this
    const tree = component()
    this.pending.splice(0).forEach(effect => effect())
    return tree
  }
}

type Node = { type?: unknown; props?: Record<string, any> }
function nodes(tree: unknown): Node[] {
  if (!tree || typeof tree !== 'object') return []
  if (Array.isArray(tree)) return tree.flatMap(nodes)
  const node = tree as Node
  return [node, ...nodes(node.props?.children)]
}
function text(node: unknown): string {
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(text).join(' ')
  return node && typeof node === 'object' ? text((node as Node).props?.children) : ''
}
const label = (node: unknown) => text(node).replace(/\s+/g, ' ').trim()
const buttons = (tree: unknown) => nodes(tree).filter(node => node.type === 'button')
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }
const provider = (type: string, extra: Record<string, unknown> = {}) => ({
  type, displayName: `${type} name`, description: `${type} description`, icon: 'globe', iconBgColor: '', enabled: true, recommended: false, ...extra,
})

describe('first run with an organization sign-in', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    env.electron = true
    env.offered = true
    env.config = { isFirstLaunch: true, aiSources: { version: 2, currentId: null, sources: [] } }
    env.org = {
      state: { status: 'signed-out', name: 'Example Org', capabilities: [], boundTools: [], signingIn: false, canUnbindDevice: false },
      readFailed: false,
      deviceCode: null,
      start: vi.fn(),
      retry: vi.fn(),
      signIn: vi.fn().mockResolvedValue('succeeded'),
    }
    api.getConfig.mockResolvedValue({ success: true, data: env.config })
    api.setConfig.mockResolvedValue({ success: true })
    api.authGetProviders.mockResolvedValue({ success: true, data: [
      provider('coding-plan', { recommended: true, preset: { type: 'coding-plan', baseUrl: 'https://plan.example.invalid' } }),
      provider('other-login'),
      provider('cloud', { organizationSignIn: true }),
      provider('later-login'),
      provider('custom'),
    ] })
  })

  it('offers only Continue on the preferences screen, which leads to the model choice', async () => {
    const page = new ComponentRunner()
    const preferences = nodes(page.render(() => SetupPage())).find(node => node.type === PreferencesStep)!
    expect(Object.keys(preferences.props!)).toEqual(['onContinue'])

    const step = new ComponentRunner()
    const labels = buttons(step.render(() => PreferencesStep(preferences.props as never))).map(label)
    expect(labels.filter(text => /sign in|organization|skip/i.test(text))).toEqual([])
    expect(labels.filter(text => text === 'Continue')).toHaveLength(1)
    await buttons(step.render(() => PreferencesStep(preferences.props as never))).find(node => label(node) === 'Continue')!.props!.onClick()

    expect(nodes(page.render(() => SetupPage())).some(node => node.type === LoginSelector)).toBe(true)
    expect(env.org.signIn).not.toHaveBeenCalled()
    expect(env.org.start).not.toHaveBeenCalled()
    expect(enterApp).not.toHaveBeenCalled()
  })

  it('keeps the build\'s order on the model choice, the sign-in in the place of the login it stands for', async () => {
    const selector = new ComponentRunner()
    const props = { onSelectProvider: vi.fn(), onSelectPreset: vi.fn(), onSelectCustom: vi.fn(), onSkip: vi.fn(), onSelectOrganization: vi.fn() }
    selector.render(() => LoginSelector(props))
    await flush()
    const options = buttons(selector.render(() => LoginSelector(props))).map(label).filter(text => / name\b/.test(text) || text.startsWith('Example Org'))
    expect(options.map(text => text.split(' ')[0])).toEqual(['coding-plan', 'other-login', 'Example', 'later-login', 'custom'])
    expect(options.join('|')).not.toContain('cloud name')
  })

  describe('the organization entry on the model choice, whatever the sign-in state', () => {
    const active = { status: 'active', name: 'Example Org', account: { displayName: 'Example Member' }, capabilities: [{ id: 'model', label: 'Models', status: 'ready' }], boundTools: [], signingIn: false, canUnbindDevice: false }
    async function choice(state: Record<string, unknown> | null, readFailed = false) {
      env.org.state = state
      env.org.readFailed = readFailed
      const selector = new ComponentRunner()
      const props = { onSelectProvider: vi.fn(), onSelectPreset: vi.fn(), onSelectCustom: vi.fn(), onSkip: vi.fn(), onSelectOrganization: vi.fn(), onContinueSignedIn: vi.fn() }
      selector.render(() => LoginSelector(props))
      await flush()
      // Before the first read answers, the sign-in's own name is not known yet.
      const rows = buttons(selector.render(() => LoginSelector(props))).filter(node => / name\b/.test(label(node)) || /^(Example Org|Organization)\b/.test(label(node)))
      return { props, rows, order: rows.map(node => label(node).split(' ')[0].replace('Organization', 'Example')), entry: rows[2] }
    }

    it('shows who is signed in, in the same place, and one click enters the app', async () => {
      const { props, order, entry } = await choice(active)
      expect(order).toEqual(['coding-plan', 'other-login', 'Example', 'later-login', 'custom'])
      expect(label(entry)).toContain('Signed in as {{name}}')
      entry.props!.onClick()
      expect(props.onContinueSignedIn).toHaveBeenCalledOnce()
      expect(props.onSelectOrganization).not.toHaveBeenCalled()
    })

    it('stays in place, quietly checking and not clickable, while an earlier sign-in is restored', async () => {
      for (const state of [null, { ...active, status: 'restoring' }, { ...active, status: 'loading' }]) {
        const { props, order, entry } = await choice(state)
        expect(order).toEqual(['coding-plan', 'other-login', 'Example', 'later-login', 'custom'])
        expect(label(entry)).toContain('Checking your sign-in…')
        expect(entry.props!.disabled).toBe(true)
        entry.props!.onClick()
        expect(props.onSelectOrganization).not.toHaveBeenCalled()
        expect(props.onContinueSignedIn).not.toHaveBeenCalled()
      }
    })

    it('offers no way forward while it waits for the sign-in window', async () => {
      const arrow = (node: unknown) => nodes(node).some(child => child.type === ChevronRight)
      const signedOut = { ...active, status: 'signed-out', account: undefined }
      expect(arrow((await choice(signedOut)).entry)).toBe(true)
      const { props, entry } = await choice({ ...signedOut, signingIn: true })
      expect(label(entry)).toContain('Waiting for sign-in…')
      expect(entry.props!.disabled).toBe(true)
      expect(arrow(entry)).toBe(false)
      entry.props!.onClick()
      expect(props.onSelectOrganization).not.toHaveBeenCalled()
    })

    it('offers Retry where the sign-in needs it, and the login itself where the sign-in cannot work here', async () => {
      const withdrawal = await choice({ ...active, status: 'signed-out', account: undefined, withdrawalPending: true })
      expect(label(withdrawal.entry)).toContain('Earlier access may still work until it expires.')
      withdrawal.entry.props!.onClick()
      expect(env.org.retry).toHaveBeenCalledOnce()
      expect(withdrawal.props.onSelectOrganization).not.toHaveBeenCalled()

      const incompatible = await choice({ ...active, status: 'unavailable', unavailableReason: 'incompatible' })
      expect(incompatible.order).toEqual(['coding-plan', 'other-login', 'cloud', 'later-login', 'custom'])
      incompatible.entry.props!.onClick()
      expect(incompatible.props.onSelectProvider).toHaveBeenCalledWith('cloud')
    })

    it('shows Retry working while it runs, and takes no second click until it settles', async () => {
      let settle!: () => void
      env.org.retry = vi.fn(() => new Promise<void>(resolve => { settle = resolve }))
      env.org.state = { ...active, status: 'signed-out', account: undefined, withdrawalPending: true }
      const selector = new ComponentRunner()
      const props = { onSelectProvider: vi.fn(), onSelectPreset: vi.fn(), onSelectCustom: vi.fn(), onSkip: vi.fn(), onSelectOrganization: vi.fn(), onContinueSignedIn: vi.fn() }
      selector.render(() => LoginSelector(props))
      await flush()
      const entry = () => buttons(selector.render(() => LoginSelector(props))).find(node => /^Example Org\b/.test(label(node)))!
      entry().props!.onClick()
      expect(entry().props!.disabled).toBe(true)
      expect(entry().props!['aria-busy']).toBe(true)
      entry().props!.onClick()
      expect(env.org.retry).toHaveBeenCalledOnce()
      settle()
      await flush()
      expect(entry().props!.disabled).toBe(false)
    })
  })

  it.each([
    ['a remote client', { electron: false, offered: true }],
    ['a build that does not offer the sign-in', { electron: true, offered: false }],
  ])('keeps the login the sign-in stands for as itself in %s', async (_where, { electron, offered }) => {
    env.electron = electron
    env.offered = offered
    const selector = new ComponentRunner()
    const props = { onSelectProvider: vi.fn(), onSelectPreset: vi.fn(), onSelectCustom: vi.fn(), onSkip: vi.fn(), onSelectOrganization: vi.fn() }
    selector.render(() => LoginSelector(props))
    await flush()
    const rows = buttons(selector.render(() => LoginSelector(props)))
    expect(rows.map(label).join('|')).not.toContain('Example Org')
    const login = rows.find(node => label(node).startsWith('cloud name'))!
    expect(login.props!.disabled).toBeFalsy()
    login.props!.onClick()
    expect(props.onSelectProvider).toHaveBeenCalledWith('cloud')
    expect(props.onSelectOrganization).not.toHaveBeenCalled()
  })

  it('enters the app once the person chooses a sign-in that is already there', async () => {
    env.config = { ...env.config, isFirstLaunch: false }
    const page = new ComponentRunner()
    const selector = nodes(page.render(() => SetupPage())).find(node => node.type === LoginSelector)!
    selector.props!.onContinueSignedIn()
    await vi.waitFor(() => expect(enterApp).toHaveBeenCalledOnce())
    expect(env.org.signIn).not.toHaveBeenCalled()
    expect(api.setConfig).toHaveBeenLastCalledWith({ isFirstLaunch: false, modelConfigSkipped: true })
  })

  it('enters the app after signing in on the model choice, before a model arrives', async () => {
    const page = new ComponentRunner()
    env.config = { ...env.config, isFirstLaunch: false }
    const selector = nodes(page.render(() => SetupPage())).find(node => node.type === LoginSelector)!
    selector.props!.onSelectOrganization()
    await vi.waitFor(() => expect(enterApp).toHaveBeenCalledOnce())
    expect(api.setConfig).toHaveBeenLastCalledWith({ isFirstLaunch: false, modelConfigSkipped: true })
  })

  it('keeps a model that is already there, writing only the flags', async () => {
    env.config = { isFirstLaunch: false, aiSources: { version: 2, currentId: 'a', sources: [{ id: 'a', authType: 'oauth', accessToken: 'token' }] } }
    api.getConfig.mockResolvedValue({ success: true, data: env.config })
    const page = new ComponentRunner()
    const selector = nodes(page.render(() => SetupPage())).find(node => node.type === LoginSelector)!
    selector.props!.onSelectOrganization()
    await vi.waitFor(() => expect(enterApp).toHaveBeenCalledOnce())
    expect(api.setConfig).toHaveBeenCalledWith({ isFirstLaunch: false })
  })
})
