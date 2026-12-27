/**
 * AppObservabilityOverride — per-digital-human scope control: On is refused
 * with a hint when the global destination is not fully configured, consent
 * fires on every effective false→true transition (On and Off → Follow
 * global), and a failed write is surfaced.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const env = vi.hoisted(() => ({
  runner: null as any,
  updateAppOverrides: vi.fn(),
  confirm: vi.fn(),
  getConfig: null as null | (() => Promise<any>),
}))

vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (value: any) => env.runner.state(value),
  useCallback: (fn: any) => fn,
  useEffect: (effect: any) => { effect() },
}))
vi.mock('../../../src/renderer/i18n', () => ({
  useTranslation: () => ({ t: (text: string, values?: Record<string, unknown>) => text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? '')) }),
}))
vi.mock('../../../src/renderer/api', () => ({ api: { getConfig: () => env.getConfig ? env.getConfig() : Promise.resolve({ success: false }) } }))
vi.mock('../../../src/renderer/stores/apps.store', () => ({
  useAppsStore: () => ({ updateAppOverrides: env.updateAppOverrides }),
}))
vi.mock('../../../src/renderer/stores/app.store', () => ({
  useAppStore: () => ({}),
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
  render(component: () => any) { this.index = 0; env.runner = this; return component() }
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
const settle = () => new Promise(r => setTimeout(r, 0))

function globalConfig(langfuse: Record<string, unknown> | null) {
  return { observability: langfuse ? { langfuse } : undefined } as any
}
const complete = { enabled: true, baseUrl: 'https://lf.example', publicKey: 'pk', secretKey: 'sk' }

beforeEach(() => {
  env.getConfig = null
  env.updateAppOverrides.mockReset().mockResolvedValue(true)
  env.confirm.mockReset().mockResolvedValue(true)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describe('per-digital-human observability override', () => {
  it('On with an unconfigured global destination is refused with a hint and no write', async () => {
    const runner = new ComponentRunner()
    const render = () => runner.render(() => AppObservabilityOverride({ appId: 'dh-9', override: undefined, globalConfig: globalConfig(null) }) as any)
    let tree = render()
    nodes(tree).find(n => n.type === 'button' && textOf(n) === 'On').props.onClick()
    await settle()
    expect(env.updateAppOverrides).not.toHaveBeenCalled()
    tree = render()
    expect(alertsIn(tree).join(' ')).toContain('not fully configured')
  })

  it('On with a complete destination asks consent and writes the override', async () => {
    const runner = new ComponentRunner()
    // Global fields complete but the global switch OFF: choosing On is an
    // effective false→true transition for this digital human.
    const off = { ...complete, enabled: false }
    const tree = runner.render(() => AppObservabilityOverride({ appId: 'dh-9', override: undefined, globalConfig: globalConfig(off) }) as any)
    nodes(tree).find(n => n.type === 'button' && textOf(n) === 'On').props.onClick()
    await settle()
    expect(env.confirm).toHaveBeenCalledTimes(1)
    expect(env.updateAppOverrides).toHaveBeenCalledWith('dh-9', { observabilityEnabled: true })
  })

  it('Off → Follow global while the global switch is on also asks consent (effective false→true)', async () => {
    const runner = new ComponentRunner()
    const tree = runner.render(() => AppObservabilityOverride({ appId: 'dh-9', override: false, globalConfig: globalConfig(complete) }) as any)
    nodes(tree).find(n => n.type === 'button' && textOf(n) === 'Follow global').props.onClick()
    await settle()
    expect(env.confirm).toHaveBeenCalledTimes(1)
    expect(env.updateAppOverrides).toHaveBeenCalledWith('dh-9', { observabilityEnabled: undefined })
  })

  it('Follow global while the global switch is off changes nothing effective — no consent, write proceeds', async () => {
    const runner = new ComponentRunner()
    const off = { ...complete, enabled: false }
    const tree = runner.render(() => AppObservabilityOverride({ appId: 'dh-9', override: false, globalConfig: globalConfig(off) }) as any)
    nodes(tree).find(n => n.type === 'button' && textOf(n) === 'Follow global').props.onClick()
    await settle()
    expect(env.confirm).not.toHaveBeenCalled()
    expect(env.updateAppOverrides).toHaveBeenCalledWith('dh-9', { observabilityEnabled: undefined })
  })

  it('a failed write is surfaced, not silent', async () => {
    const runner = new ComponentRunner()
    env.updateAppOverrides.mockResolvedValue(false)
    const render = () => runner.render(() => AppObservabilityOverride({ appId: 'dh-9', override: undefined, globalConfig: globalConfig(complete) }) as any)
    let tree = render()
    nodes(tree).find(n => n.type === 'button' && textOf(n) === 'On').props.onClick()
    await settle()
    tree = render()
    expect(alertsIn(tree).join(' ')).toContain('Could not save')
  })
})

describe('paused status when connection details are missing', () => {
  it('a saved On preference with a cleared global secret shows Paused + recovery, not "are sent", and keeps the preference', () => {
    const runner = new ComponentRunner()
    const missingSecret = { enabled: true, baseUrl: 'https://lf.example', publicKey: 'pk', secretKey: '' }
    const tree = runner.render(() => AppObservabilityOverride({ appId: 'dh-9', override: true, globalConfig: globalConfig(missingSecret) }) as any)
    const text = textOf(tree)
    expect(text).toContain('Paused')
    expect(text).toContain('Settings > Advanced')
    expect(text).not.toContain('are sent to the observability service')
  })

  it('explicit Off still works from the paused state without being blocked', async () => {
    const runner = new ComponentRunner()
    const missingSecret = { enabled: true, baseUrl: 'https://lf.example', publicKey: 'pk', secretKey: '' }
    const tree = runner.render(() => AppObservabilityOverride({ appId: 'dh-9', override: true, globalConfig: globalConfig(missingSecret) }) as any)
    nodes(tree).find(n => n.type === 'button' && textOf(n) === 'Off').props.onClick()
    await settle()
    expect(env.updateAppOverrides).toHaveBeenCalledWith('dh-9', { observabilityEnabled: false })
  })
})

describe('Follow global uses CURRENT effective global settings (another client changed it)', () => {
  it('stale prop says global On, but fresh server says global Off -> Follow global on an Off override does NOT prompt and applies inherit', async () => {
    const runner = new ComponentRunner()
    env.getConfig = async () => ({ success: true, data: globalConfig({ ...complete, enabled: false }) })
    const tree = runner.render(() => AppObservabilityOverride({ appId: 'dh-9', override: false, globalConfig: globalConfig({ ...complete, enabled: true }) }) as any)
    nodes(tree).find(n => n.type === 'button' && textOf(n) === 'Follow global').props.onClick()
    await settle()
    expect(env.confirm).not.toHaveBeenCalled() // fresh effective false, no transition to enabled
    expect(env.updateAppOverrides).toHaveBeenCalledWith('dh-9', { observabilityEnabled: undefined })
  })

  it('stale prop says global Off, but fresh server says global On -> Off→Follow global PROMPTS; cancellation writes nothing', async () => {
    const runner = new ComponentRunner()
    env.getConfig = async () => ({ success: true, data: globalConfig({ ...complete, enabled: true }) })
    env.confirm.mockResolvedValue(false) // user cancels
    const tree = runner.render(() => AppObservabilityOverride({ appId: 'dh-9', override: false, globalConfig: globalConfig({ ...complete, enabled: false }) }) as any)
    nodes(tree).find(n => n.type === 'button' && textOf(n) === 'Follow global').props.onClick()
    await settle()
    expect(env.confirm).toHaveBeenCalledTimes(1) // prompted using fresh global On
    expect(env.updateAppOverrides).not.toHaveBeenCalled() // cancelled -> no write
  })

  it('switching OFF from On never prompts even if fresh global changed', async () => {
    const runner = new ComponentRunner()
    env.getConfig = async () => ({ success: true, data: globalConfig({ ...complete, enabled: true }) })
    const tree = runner.render(() => AppObservabilityOverride({ appId: 'dh-9', override: true, globalConfig: globalConfig(complete) }) as any)
    nodes(tree).find(n => n.type === 'button' && textOf(n) === 'Off').props.onClick()
    await settle()
    expect(env.confirm).not.toHaveBeenCalled()
    expect(env.updateAppOverrides).toHaveBeenCalledWith('dh-9', { observabilityEnabled: false })
  })
})
