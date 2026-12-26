/**
 * The organization's model accounts as the card and the composer popover list
 * them, with the retry a not-connected one offers.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { OrgSignInState } from '../../../src/shared/types/enterprise-identity'
import type { AISource } from '../../../src/shared/types/ai-sources'

const env = vi.hoisted(() => ({
  values: [] as unknown[],
  index: 0,
  effects: [] as (() => void)[],
  state: null as OrgSignInState | null,
  connect: vi.fn(),
}))

vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (initial: unknown) => {
    const index = env.index++
    if (!(index in env.values)) env.values[index] = initial
    return [env.values[index], (next: unknown) => { env.values[index] = next }]
  },
  useEffect: (effect: () => void) => { env.effects.push(effect) },
}))
vi.mock('../../../src/renderer/i18n', () => ({
  useTranslation: () => ({ t: (text: string, values?: Record<string, unknown>) => text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? '')) }),
}))
vi.mock('../../../src/renderer/api', () => ({ api: { aiSourcesConnectOrganizationAccount: env.connect } }))
vi.mock('../../../src/renderer/stores/org-sign-in.store', () => ({
  useOrgSignInStore: (select: (value: { state: OrgSignInState | null }) => unknown) => select({ state: env.state }),
}))

import { useOrgModelAccountList } from '../../../src/renderer/components/org-sign-in/useOrgModelAccountList'

const active: OrgSignInState = {
  status: 'active', name: 'Example Org', account: { displayName: 'Example Member' },
  capabilities: [{ id: 'model', label: 'Models', status: 'ready' }],
  modelAccounts: [{ aiSourceType: 'cloud', label: 'Trial models', capability: 'model' }],
  boundTools: [], signingIn: false, canUnbindDevice: true,
}
const account = { id: 'org', provider: 'cloud', managedBy: 'organization', accessToken: 'tok' } as AISource

function render(sources: AISource[], busy = false) {
  env.index = 0
  env.effects = []
  const list = useOrgModelAccountList(sources, busy)
  for (const effect of env.effects) effect()
  return list
}

describe('the organization\'s model account list', () => {
  beforeEach(() => {
    env.values = []
    env.state = active
    env.connect.mockReset()
  })

  it('lists each account the build names as its account stands', () => {
    expect(render([account]).rows).toEqual([{ aiSourceType: 'cloud', label: 'Trial models', status: 'ready' }])
    expect(render([]).rows).toEqual([{ aiSourceType: 'cloud', label: 'Trial models', status: 'not-connected' }])
  })

  it('connects a not-connected account once and names a failure there', async () => {
    env.connect.mockResolvedValue({ success: false, error: 'denied' })
    render([]).onRetry('cloud')
    expect(render([]).retrying).toBe('cloud')
    await vi.waitFor(() => expect(render([]).error).toEqual({ aiSourceType: 'cloud', message: 'Could not connect Trial models. Please try again later.' }))
    expect(env.connect).toHaveBeenCalledWith('cloud')
    expect(render([]).retrying).toBeNull()
  })

  it('shows no failure once the account connects', async () => {
    env.connect.mockResolvedValue({ success: true })
    render([]).onRetry('cloud')
    expect(render([]).retrying).toBe('cloud')
    await vi.waitFor(() => expect(render([]).retrying).toBeNull())
    expect(render([]).error).toBeNull()

    env.connect.mockResolvedValue({ success: false })
    render([]).onRetry('cloud')
    await vi.waitFor(() => expect(render([]).error).toMatchObject({ aiSourceType: 'cloud' }))
    expect(env.connect.mock.calls).toEqual([['cloud'], ['cloud']])
    // The account arrives through the sources-changed event; the old failure goes with it.
    render([account])
    expect(render([account]).error).toBeNull()
  })

  it('ignores a second retry while one is running', async () => {
    let finish!: (result: { success: boolean }) => void
    env.connect.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    render([]).onRetry('cloud')
    render([]).onRetry('cloud')
    expect(env.connect).toHaveBeenCalledTimes(1)
    finish({ success: true })
    await vi.waitFor(() => expect(render([]).retrying).toBeNull())
    render([]).onRetry('cloud')
    expect(env.connect).toHaveBeenCalledTimes(2)
    finish({ success: true })
    await vi.waitFor(() => expect(render([]).retrying).toBeNull())
  })

  it('is disabled while the caller is busy or the sign-in is running', () => {
    expect(render([], true).disabled).toBe(true)
    env.state = { ...active, signingIn: true }
    expect(render([]).disabled).toBe(true)
    env.state = active
    expect(render([]).disabled).toBe(false)
  })
})
