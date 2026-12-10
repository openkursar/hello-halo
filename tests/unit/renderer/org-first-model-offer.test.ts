/**
 * Someone with no AI source in a build with the organization sign-in: the
 * model picker offers the model account the sign-in brings above the way to
 * other sources, the model button says no model is configured, and the home
 * page says it in one line whose link signs in. Builds without the sign-in
 * stay as they are.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { OrgSignInState } from '../../../src/shared/types/enterprise-identity'

const env = vi.hoisted(() => ({
  desktop: true, offered: true, mobile: false, pinned: false,
  state: null as OrgSignInState | null,
  sources: [] as unknown[],
  stored: new Map<string, string>(),
}))

vi.mock('../../../src/renderer/i18n', () => ({
  useTranslation: () => ({ t: (text: string, values?: Record<string, unknown>) => text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? '')) }),
  getCurrentLanguage: () => 'en',
}))
vi.mock('../../../src/renderer/api/transport', () => ({ isElectron: () => env.desktop }))
vi.mock('../../../src/renderer/api/enterprise-identity.api', () => ({ orgSignInOffered: () => env.offered }))
vi.mock('../../../src/renderer/api', () => ({ api: {} }))
vi.mock('../../../src/renderer/stores/org-sign-in.store', () => {
  const store = () => ({ state: env.state, readFailed: false, lastResult: null, deviceCode: null, start: () => {}, signIn: vi.fn() })
  return { useOrgSignInStore: (select: (value: ReturnType<typeof store>) => unknown) => select(store()) }
})
vi.mock('../../../src/renderer/stores/app.store', () => {
  const store = () => ({
    config: { aiSources: { version: 2, currentId: null, sources: env.sources, groups: env.pinned ? [{ id: 'group', name: 'Daily', members: [] }] : [] } },
    navigate: vi.fn(), setConfig: vi.fn(),
  })
  return { useAppStore: Object.assign((select?: (value: ReturnType<typeof store>) => unknown) => select ? select(store()) : store(), { getState: store }) }
})
vi.mock('../../../src/renderer/stores/apps.store', () => ({ useAppsStore: (select: (value: { apps: [] }) => unknown) => select({ apps: [] }) }))
vi.mock('../../../src/renderer/stores/chat.store', () => {
  const state = { currentSpaceId: null, conversationCache: new Map(), sessionInitInfo: new Map() }
  return {
    useChatStore: Object.assign((select?: (value: typeof state) => unknown) => select ? select(state) : state, { getState: () => state }),
    selectActiveConversationId: () => null,
    useIsGenerating: () => false,
  }
})
vi.mock('../../../src/renderer/hooks/useActiveModelTarget', () => ({
  useActiveModelTarget: () => env.pinned
    ? { kind: 'conversation', conversationId: 'c1', conversation: { id: 'c1', modelSourceId: 'group', modelId: 'halo-auto' } }
    : { kind: 'none' },
}))
vi.mock('../../../src/renderer/hooks/useIsMobile', () => ({ useIsMobile: () => env.mobile }))
vi.mock('../../../src/renderer/hooks/useFreshModelCatalogs', () => ({ useFreshModelCatalogs: () => {} }))
vi.mock('../../../src/renderer/hooks/useConversationGroupRoute', () => ({ useConversationGroupRoute: () => null }))
vi.mock('../../../src/renderer/services/home-telemetry', () => ({ trackHome: vi.fn() }))
vi.mock('../../../src/renderer/utils/people-navigation', () => ({ openPersonModelSettings: vi.fn() }))
vi.mock('../../../src/renderer/utils/group-navigation', () => ({ openGroupEditor: vi.fn() }))
vi.mock('../../../src/renderer/components/ai-config/ThinkingLevelControl', () => ({ ThinkingLevelControl: () => null }))
vi.mock('../../../src/renderer/components/ai-config/ConversationEngineSelector', () => ({ ConversationEngineSection: () => null }))

vi.stubGlobal('localStorage', {
  getItem: (key: string) => env.stored.get(key) ?? null,
  setItem: (key: string, value: string) => { env.stored.set(key, value) },
})

const { ModelSelector, ModelSelectSheet } = await import('../../../src/renderer/components/ai-config/ModelSelector')
const { OrgSignInHomeLine } = await import('../../../src/renderer/components/org-sign-in/OrgSignInHomeLine')

const signedOut: OrgSignInState = {
  status: 'signed-out', name: 'Example Org',
  capabilities: [{ id: 'model', label: 'Models', status: 'missing' }],
  modelAccounts: [{ aiSourceType: 'cloud', label: 'Trial models', capability: 'model' }],
  boundTools: [], signingIn: false, canUnbindDevice: false,
}
const source = { id: 'local', name: 'Local', provider: 'custom', authType: 'api-key', apiKey: 'key', model: 'm', availableModels: [{ id: 'm', name: 'Local model' }] }

const button = () => renderToStaticMarkup(createElement(ModelSelector))
const sheet = () => renderToStaticMarkup(createElement(ModelSelectSheet, { onClose: () => {} }))
const homeLine = () => renderToStaticMarkup(createElement(OrgSignInHomeLine))

beforeEach(() => {
  env.desktop = true
  env.offered = true
  env.mobile = false
  env.pinned = false
  env.state = signedOut
  env.sources = []
  env.stored.clear()
})

describe('the model picker with no AI source', () => {
  it('offers the sign-in\'s model account above the way to other sources', () => {
    const html = sheet()
    expect(html).toMatch(/<p[^>]*>No model configured<\/p>/)
    expect(html).toContain('data-testid="org-model-offer"')
    expect(html).toContain('Trial models')
    expect(html).toContain('Included with Example Org')
    expect(html).toContain('No setup needed — sign in and start. The same sign-in also opens Example Org.')
    expect(html).toMatch(/<button[^>]*>Example Org<\/button>/)
    expect(html.indexOf('org-model-offer')).toBeLessThan(html.indexOf('Set up another AI source'))
    expect(html).not.toContain('Configure AI Source')
  })

  it('names the configured entry rather than the sign-in in the offer', () => {
    env.state = { ...signedOut, entryLabel: 'Workspace tools' }
    const html = sheet()
    expect(html).toContain('Included with Example Org')
    expect(html).toContain('The same sign-in also opens Workspace tools.')
  })

  it('is as before without the sign-in, on a remote client, with a source, or once signing in is not the way', () => {
    for (const change of [
      () => { env.offered = false },
      () => { env.desktop = false },
      () => { env.state = { ...signedOut, status: 'restoring' } },
      () => { env.state = { ...signedOut, modelAccounts: undefined } },
    ]) {
      env.desktop = true
      env.offered = true
      env.state = signedOut
      change()
      const html = sheet()
      expect(html).not.toContain('org-model-offer')
      expect(html).toContain('Configure AI Source')
    }
    env.desktop = true
    env.offered = true
    env.state = signedOut
    env.sources = [source]
    expect(sheet()).not.toContain('org-model-offer')
  })
})

describe('the model button with no AI source', () => {
  it('says no model is configured, with the amber dot, in a build with the sign-in', () => {
    const html = button()
    expect(html).toContain('aria-label="No model configured"')
    expect(html).toContain('bg-halo-warning')
  })

  it('keeps an empty pinned group on remote clients and offers a first model on desktop', () => {
    env.pinned = true
    env.desktop = false
    expect(button()).toContain('aria-label="Daily · Auto"')
    expect(button()).not.toContain('bg-halo-warning')
    expect(sheet()).toMatch(/<p[^>]*>Daily · Auto<\/p>/)
    env.desktop = true
    expect(button()).toContain('aria-label="No model configured"')
    expect(sheet()).toContain('org-model-offer')
    env.pinned = false
    env.desktop = false
    expect(button()).toContain('aria-label="No model configured"')
  })

  it('is unchanged without the sign-in or with a source', () => {
    env.offered = false
    expect(button()).toContain('aria-label="No model"')
    expect(button()).not.toContain('bg-halo-warning')
    env.offered = true
    env.sources = [source]
    expect(button()).not.toContain('No model configured')
  })
})

describe('the home line', () => {
  it('says there is no model yet with the sign-in as the link, and a way to hide it', () => {
    const html = homeLine()
    expect(html).toContain('data-testid="org-sign-in-home-line"')
    expect(html).toMatch(/No model available yet\. Sign in to <button[^>]*data-testid="org-sign-in-home-link"[^>]*>Example Org<\/button> to start right away\./)
    expect(html).toContain('aria-label="Don&#x27;t show again"')
  })

  it('offers switching sign-in after an intranet-only user removes their last source', () => {
    env.state = { ...signedOut, status: 'active', capabilities: [
      ...signedOut.capabilities, { id: 'intranet', label: 'Internal systems', status: 'ready' },
    ] }
    env.sources = [source]
    expect(homeLine()).toBe('')
    env.sources = []
    expect(sheet()).toMatch(/<button[^>]*>Switch<\/button>/)
    expect(homeLine()).toContain('org-sign-in-home-link')
  })

  it('stays hidden once dismissed', () => {
    env.stored.set('halo.orgSignIn.homeLine.dismissed', '1')
    expect(homeLine()).toBe('')
  })

  it('is absent with a source, on a remote client, without the sign-in, or once signed in', () => {
    env.sources = [source]
    expect(homeLine()).toBe('')
    env.sources = []
    env.desktop = false
    expect(homeLine()).toBe('')
    env.desktop = true
    env.offered = false
    expect(homeLine()).toBe('')
    env.offered = true
    env.state = { ...signedOut, status: 'active', capabilities: [{ id: 'model', label: 'Models', status: 'ready' }] }
    expect(homeLine()).toBe('')
  })
})
