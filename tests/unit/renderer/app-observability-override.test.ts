/**
 * AppObservabilityOverride — per-digital-human scope control: On is refused
 * with a hint when the global destination is not fully configured, consent
 * fires on every effective false→true transition using fresh global settings,
 * failed refreshes refuse enabling, Off does not wait on a global read, paused
 * status renders for incomplete saved connection details, and display state
 * updates immediately after a confirmed write.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const env = vi.hoisted(() => ({
  runner: null as any,
  updateAppOverrides: vi.fn(),
  confirm: vi.fn(),
  getConfig: null as null | (() => Promise<any>),
  lastGlobal: undefined as any,
}))

vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (value: any) => env.runner.state(value),
  useCallback: (fn: any) => fn,
  useRef: (init: any) => env.runner.ref(init),
  useEffect: (fn: any) => { fn() },
}))
vi.mock('../../../src/renderer/i18n', () => ({
  useTranslation: () => ({ t: (text: string, values?: Record<string, unknown>) => text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? '')) }),
}))
vi.mock('../../../src/renderer/api', () => ({
  api: {
    getConfig: () => env.getConfig ? env.getConfig() : Promise.resolve({ success: true, data: env.lastGlobal }),
  },
}))
vi.mock('../../../src/renderer/stores/apps.store', () => ({
  useAppsStore: () => ({ updateAppOverrides: env.updateAppOverrides }),
}))
vi.mock('../../../src/renderer/hooks/useConfirmDialog', () => ({
  useConfirmDialog: () => ({ showConfirm: env.confirm, DialogComponent: null }),
}))

import { AppObservabilityOverride } from '../../../src/renderer/components/apps/AppObservabilityOverride'

class ComponentRunner {
  values: any[] = []
  index = 0
  state(initial: any) {
    const index = this.index++
    if (!(index in this.values)) this.values[index] = typeof initial === 'function' ? initial() : initial
    return [this.values[index], (update: any) => { this.values[index] = typeof update === 'function' ? update(this.values[index]) : update }]
  }
  ref(initial: any) {
    const index = this.index++
    if (!(index in this.values)) this.values[index] = { current: initial }
    return this.values[index]
  }
  render(props: any) {
    this.index = 0
    env.runner = this
    return AppObservabilityOverride(props) as any
  }
}

function renderOverride(props: any) {
  env.lastGlobal = props.globalConfig
  env.runner.render(props)
  return env.runner.render(props)
}

function nodes(tree: any): any[] {
  if (!tree || typeof tree !== 'object') return []
  if (typeof tree.type === 'function') return [tree, ...nodes(tree.type(tree.props))]
  return [tree, ...[tree.props?.children].flat(Infinity).flatMap(nodes)]
}
const textOf = (node: any): string =>
  node && typeof node === 'object'
    ? [node?.props?.children].flat(Infinity).map(child => typeof child === 'string' ? child : child && typeof child === 'object' ? textOf(child) : '').join('')
    : ''
const alertsIn = (tree: any) => nodes(tree).filter(n => n.props?.role === 'alert').map(textOf)
const btn = (tree: any, label: string) => nodes(tree).find(n => n.type === 'button' && textOf(n) === label)
const settle = () => new Promise(r => setTimeout(r, 0))

function globalConfig(langfuse: Record<string, unknown> | null) {
  return { observability: langfuse ? { langfuse } : undefined } as any
}
const complete = { enabled: true, baseUrl: 'https://lf.example', publicKey: 'pk', secretKey: 'sk' }

beforeEach(() => {
  env.runner = new ComponentRunner()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  env.getConfig = null
  env.lastGlobal = undefined
  env.updateAppOverrides.mockReset().mockResolvedValue(true)
  env.confirm.mockReset().mockResolvedValue(true)
})

describe('per-digital-human observability override', () => {
  it('On with an unconfigured global destination is refused with a hint and no write', async () => {
    const props = { appId: 'dh-9', override: undefined, globalConfig: globalConfig(null) }
    const tree = renderOverride(props)
    btn(tree, 'On').props.onClick()
    await settle()
    expect(env.updateAppOverrides).not.toHaveBeenCalled()
    expect(alertsIn(renderOverride(props)).join(' ')).toContain('not fully configured')
  })

  it('On with a complete destination asks consent and writes the override, and display updates immediately after write', async () => {
    const props = { appId: 'dh-9', override: undefined, globalConfig: globalConfig({ ...complete, enabled: false }) }
    renderOverride(props)
    btn(env.runner.render(props), 'On').props.onClick()
    await settle()
    expect(env.confirm).toHaveBeenCalledTimes(1)
    expect(env.updateAppOverrides).toHaveBeenCalledWith('dh-9', { observabilityEnabled: true })
    // Even when parent props have NOT yet refreshed, committed state renders effective result:
    const after = env.runner.render(props)
    expect(textOf(after)).toContain('are sent to the observability service')
  })

  it('Off → Follow global while fresh global is on prompts (fresh read used for confirmation and display); success shows sending immediately', async () => {
    const staleProps = { appId: 'dh-9', override: false, globalConfig: globalConfig({ ...complete, enabled: false }) }
    renderOverride(staleProps)
    env.getConfig = async () => ({ success: true, data: globalConfig({ ...complete, enabled: true }) })
    btn(env.runner.render(staleProps), 'Follow global').props.onClick()
    await settle()
    expect(env.confirm).toHaveBeenCalledTimes(1)
    expect(env.updateAppOverrides).toHaveBeenCalledWith('dh-9', { observabilityEnabled: undefined })
    expect(textOf(env.runner.render(staleProps))).toContain('are sent to the observability service')
  })

  it('Follow global while fresh global is off changes nothing effective — no consent, write proceeds', async () => {
    const props = { appId: 'dh-9', override: false, globalConfig: globalConfig({ ...complete, enabled: false }) }
    renderOverride(props)
    btn(env.runner.render(props), 'Follow global').props.onClick()
    await settle()
    expect(env.confirm).not.toHaveBeenCalled()
    expect(env.updateAppOverrides).toHaveBeenCalledWith('dh-9', { observabilityEnabled: undefined })
  })

  it('a failed write is surfaced, not silent', async () => {
    env.updateAppOverrides.mockResolvedValue(false)
    const props = { appId: 'dh-9', override: undefined, globalConfig: globalConfig({ ...complete, enabled: false }) }
    renderOverride(props)
    btn(env.runner.render(props), 'On').props.onClick()
    await settle()
    expect(alertsIn(env.runner.render(props)).join(' ')).toContain('Could not save')
  })
})

describe('paused status when connection details are missing', () => {
  it('a saved On preference with a cleared global secret shows Paused + recovery, not "are sent", and keeps the preference', () => {
    const props = { appId: 'dh-9', override: true, globalConfig: globalConfig({ enabled: true, baseUrl: 'https://lf.example', publicKey: 'pk', secretKey: '' }) }
    const tree = renderOverride(props)
    const text = textOf(tree)
    expect(text).toContain('Paused')
    expect(text).toContain('Settings > Advanced')
    expect(text).not.toContain('are sent to the observability service')
  })

  it('explicit Off still works from the paused state without being blocked and does not read global config', async () => {
    const getConfigSpy = vi.fn(async () => ({ success: true, data: globalConfig(complete) }))
    env.getConfig = getConfigSpy
    const props = { appId: 'dh-9', override: true, globalConfig: globalConfig({ enabled: true, baseUrl: 'https://lf.example', publicKey: 'pk', secretKey: '' }) }
    const tree = renderOverride(props)
    btn(tree, 'Off').props.onClick()
    await settle()
    expect(getConfigSpy).not.toHaveBeenCalled() // Off never waits on a global read
    expect(env.updateAppOverrides).toHaveBeenCalledWith('dh-9', { observabilityEnabled: false })
  })
})

describe('round-16 refresh failure and cancellation semantics', () => {
  it('failed refresh refuses enabling (On) without write or prompt', async () => {
    env.getConfig = async () => { throw new Error('network down') }
    const props = { appId: 'dh-9', override: undefined, globalConfig: globalConfig({ ...complete, enabled: false }) }
    renderOverride(props)
    btn(env.runner.render(props), 'On').props.onClick()
    await settle()
    expect(env.confirm).not.toHaveBeenCalled()
    expect(env.updateAppOverrides).not.toHaveBeenCalled()
    expect(alertsIn(env.runner.render(props)).join(' ')).toContain('Could not verify current global settings')
  })

  it('failed refresh refuses Follow global that might enable, while unverified unchanged/disabling writes are not prompted', async () => {
    env.getConfig = async () => ({ success: false, error: 'offline' })
    const props = { appId: 'dh-9', override: false, globalConfig: globalConfig({ ...complete, enabled: true }) }
    renderOverride(props)
    btn(env.runner.render(props), 'Follow global').props.onClick()
    await settle()
    expect(env.updateAppOverrides).not.toHaveBeenCalled()
    expect(env.confirm).not.toHaveBeenCalled()
  })
})
