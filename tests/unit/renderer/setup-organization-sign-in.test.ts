/**
 * First run with an organization sign-in: signing in from either screen
 * enters the app, and a model that has not arrived yet counts as "configure
 * later" without overwriting the account that comes with the sign-in.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const env = vi.hoisted(() => ({
  index: 0,
  values: [] as unknown[],
  config: { isFirstLaunch: true, aiSources: { version: 2, currentId: null, sources: [] } } as Record<string, unknown>,
  org: {
    state: { status: 'signed-out', name: 'Example Org', capabilities: [], boundTools: [], signingIn: false, canUnbindDevice: false },
    readFailed: false,
    lastResult: null,
    start: vi.fn(),
    retry: vi.fn(),
    signIn: vi.fn(),
  } as Record<string, unknown>,
}))
const api = vi.hoisted(() => ({ getConfig: vi.fn(), setConfig: vi.fn() }))
const enterApp = vi.hoisted(() => vi.fn(async () => {}))
const refreshConfig = vi.hoisted(() => vi.fn(async () => {}))

vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (initial: unknown) => {
    const index = env.index++
    if (!(index in env.values)) env.values[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial
    return [env.values[index], (value: unknown) => { env.values[index] = value }]
  },
  useEffect: () => {},
}))
vi.mock('../../../src/renderer/i18n', () => ({
  useTranslation: () => ({ t: (text: string) => text }),
  SUPPORTED_LOCALES: { en: 'English' },
}))
vi.mock('../../../src/renderer/hooks/useLanguagePicker', () => ({ useLanguagePicker: () => ['en', vi.fn()] }))
vi.mock('../../../src/renderer/hooks/useOAuthLogin', () => ({ useOAuthLogin: () => ({ login: null }) }))
vi.mock('../../../src/renderer/api', () => ({ api }))
vi.mock('../../../src/renderer/api/transport', () => ({ isElectron: () => true }))
vi.mock('../../../src/renderer/api/enterprise-identity.api', () => ({ orgSignInOffered: () => true }))
vi.mock('../../../src/renderer/stores/app.store', () => {
  const store = () => ({ enterApp, setConfig: vi.fn(), refreshConfig, config: env.config })
  return { useAppStore: Object.assign((select?: (s: unknown) => unknown) => select ? select(store()) : store(), { getState: store }) }
})
vi.mock('../../../src/renderer/stores/org-sign-in.store', () => ({
  useOrgSignInStore: Object.assign(() => env.org, { getState: () => env.org }),
}))
vi.mock('../../../src/renderer/components/setup/LoginSelector', () => ({ LoginSelector: function LoginSelector() { return null } }))
vi.mock('../../../src/renderer/components/brand/HaloLogo', () => ({ HaloLogo: () => null }))

const { SetupPage } = await import('../../../src/renderer/pages/SetupPage')
const { PreferencesStep } = await import('../../../src/renderer/components/setup/PreferencesStep')
const { OrganizationSetupActions } = await import('../../../src/renderer/components/setup/OrganizationSetupActions')

type Node = { type?: unknown; props?: Record<string, any> }
function nodes(tree: unknown): Node[] {
  if (!tree || typeof tree !== 'object') return []
  if (Array.isArray(tree)) return tree.flatMap(nodes)
  const node = tree as Node
  return [node, ...nodes(node.props?.children)]
}
function render(component: (props: any) => unknown, props: Record<string, unknown> = {}) {
  env.index = 0
  env.values = []
  return nodes(component(props))
}
function text(node: unknown): string {
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(text).join('')
  return node && typeof node === 'object' ? text((node as Node).props?.children) : ''
}

describe('first-run organization sign-in', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    env.config = { isFirstLaunch: true, aiSources: { version: 2, currentId: null, sources: [] } }
    api.getConfig.mockResolvedValue({ success: true, data: env.config })
    api.setConfig.mockResolvedValue({ success: true })
    ;(env.org.signIn as ReturnType<typeof vi.fn>).mockResolvedValue('succeeded')
  })

  it('enters the app after signing in on the first screen, even before a model arrives', async () => {
    const preferences = render(SetupPage).find(node => node.type === PreferencesStep)!
    const actions = render(PreferencesStep, preferences.props!).find(node => node.type === OrganizationSetupActions)!
    const signIn = render(OrganizationSetupActions, actions.props!).find(node => node.type === 'button' && text(node) === 'Sign in to {{name}}')!
    await signIn.props!.onClick()
    await vi.waitFor(() => expect(enterApp).toHaveBeenCalledOnce())
    expect(api.setConfig).toHaveBeenLastCalledWith({ isFirstLaunch: false, modelConfigSkipped: true })
  })

  it('enters the app after signing in from the model choice, writing only the flags', async () => {
    env.config = { isFirstLaunch: false, aiSources: { version: 2, currentId: 'a', sources: [{ id: 'a', authType: 'oauth', accessToken: 'token' }] } }
    api.getConfig.mockResolvedValue({ success: true, data: env.config })
    const selector = render(SetupPage).find(node => (node.type as { name?: string })?.name === 'LoginSelector')!
    selector.props!.onSelectOrganization()
    await vi.waitFor(() => expect(enterApp).toHaveBeenCalledOnce())
    expect(api.setConfig).toHaveBeenCalledWith({ isFirstLaunch: false })
  })

  it('skipping the sign-in without a model still leads to the model choice', async () => {
    const preferences = render(SetupPage).find(node => node.type === PreferencesStep)!
    const actions = render(PreferencesStep, preferences.props!).find(node => node.type === OrganizationSetupActions)!
    const skip = render(OrganizationSetupActions, actions.props!).find(node => node.type === 'button' && text(node) === 'Skip organization sign-in')!
    await skip.props!.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(enterApp).not.toHaveBeenCalled()
    expect(env.org.signIn).not.toHaveBeenCalled()
  })
})
