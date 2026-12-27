import { __resetObservabilityVerifiedCacheForTests } from '../../../src/renderer/components/apps/observability-verified-cache'
/**
 * Round 24 — inherited unverified status priority and remote-vs-desktop copy
 * in AppObservabilityOverride (self-contained hook runner; asserts the direct
 * status paragraph rendered in the JSX tree).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const env = vi.hoisted(() => ({
  runner: null as any,
  updateAppOverrides: vi.fn(),
  confirm: vi.fn(),
  isRemoteMode: false,
  serverBackend: false,
  getConfigImpl: null as null | (() => Promise<any>),
  currentOverride: undefined as boolean | undefined,
}))

vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (value: any) => env.runner.state(value),
  useRef: (init: any) => env.runner.ref(init),
  useCallback: (fn: any) => fn,
  useEffect: (fn: any, deps?: any[]) => env.runner.effect(fn, deps),
}))
vi.mock('../../../src/renderer/i18n', () => ({
  useTranslation: () => ({ t: (text: string, values?: Record<string, unknown>) => text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? '')) }),
}))
vi.mock('../../../src/renderer/api', () => ({
  api: {
    isRemoteMode: () => env.isRemoteMode,
    getConfig: () => env.getConfigImpl ? env.getConfigImpl() : Promise.resolve({ success: true, data: {} }),
    appGet: () => Promise.resolve({ success: true, data: { userOverrides: { observabilityEnabled: env.currentOverride } } }),
  },
}))
vi.mock('../../../src/renderer/stores/apps.store', () => ({
  useAppsStore: () => ({ updateAppOverrides: env.updateAppOverrides }),
}))
vi.mock('../../../src/renderer/hooks/useServerBackend', () => ({ useServerBackend: () => env.serverBackend }))
vi.mock('../../../src/renderer/hooks/useConfirmDialog', () => ({
  useConfirmDialog: () => ({ showConfirm: env.confirm, DialogComponent: null }),
}))

import { AppObservabilityOverride } from '../../../src/renderer/components/apps/AppObservabilityOverride'

class Runner {
  values: any[] = []
  deps: any[][] = []
  effects: Array<() => void> = []
  index = 0
  state(initial: any) {
    const i = this.index++
    if (!(i in this.values)) this.values[i] = typeof initial === 'function' ? initial() : initial
    return [this.values[i], (u: any) => { this.values[i] = typeof u === 'function' ? u(this.values[i]) : u }]
  }
  ref(initial: any) {
    const i = this.index++
    if (!(i in this.values)) this.values[i] = { current: initial }
    return this.values[i]
  }
  effect(fn: () => void, deps?: any[]) {
    const i = this.index++
    const last = this.deps[i]
    if (!deps || !last || deps.length !== last.length || deps.some((v, k) => v !== last[k])) {
      this.deps[i] = deps ?? []
      this.effects.push(fn)
    }
  }
  render(props: any) {
    this.index = 0
    this.effects = []
    env.runner = this
    const tree = AppObservabilityOverride(props) as any
    for (const fn of this.effects.splice(0)) fn()
    return tree
  }
}

function domEls(n: any): any[] {
  if (!n || typeof n !== 'object' || typeof n.type !== 'string') return []
  return [n, ...[n.props?.children].flat(Infinity).flatMap(domEls)]
}
function childTexts(tree: any): string[] {
  return domEls(tree).map(el => el.type === 'p' || el.type === 'button'
    ? `${el.type === 'p' ? 'P' : `BTN`}:${[el.props.children].flat(Infinity).filter(c => typeof c === 'string').join('')}${el.type === 'button' ? ':' + el.props['aria-pressed'] : ''}`
    : null).filter(Boolean) as string[]
}
const btnEl = (tree: any, label: string) => domEls(tree).find(el => el.type === 'button' && [el.props.children].flat(Infinity).join('') === label)
const settle = () => new Promise(r => setTimeout(r, 0))
const complete = { enabled: true, baseUrl: 'https://lf.example', publicKey: 'pk', secretKey: 'sk' }
const globalCfg = (lf: Record<string, unknown>) => ({ observability: { langfuse: lf } })

beforeEach(() => {
  __resetObservabilityVerifiedCacheForTests()
  env.runner = new Runner()
  env.isRemoteMode = false
  env.serverBackend = false
  env.getConfigImpl = null
  env.updateAppOverrides.mockReset().mockResolvedValue(true)
  env.confirm.mockReset().mockResolvedValue(true)
})

describe('round-24 unverified inherited status priority', () => {
  it('start global Off -> save Follow global -> post-save read fails -> click Off write fails: STILL unverified (never "not exported" or "Paused")', async () => {
    env.updateAppOverrides.mockImplementation(async (_id: string, patch: Record<string, unknown>) => patch.observabilityEnabled === undefined)
    let calls = 0
    env.getConfigImpl = async () => {
      calls++
      return calls === 1 ? { success: true, data: globalCfg({ ...complete, enabled: false }) } : { success: false, code: 'CONFIG_UNREADABLE' }
    }
    const r = new Runner()
    env.currentOverride = true
    const props = { appId: 'dh-a', override: true as boolean | undefined, globalConfig: globalCfg({ ...complete, enabled: false }) }
    r.render(props)
    btnEl(r.render(props), 'Follow global').props.onClick()
    await settle()
    await new Promise(res => setTimeout(res, 10))
    let lines = childTexts(r.render(props))
    expect(lines.some(l => l.includes('BTN:Follow global:true'))).toBe(true)
    expect(lines.some(l => l.includes('P:Could not verify current global settings'))).toBe(true)

    btnEl(r.render(props), 'Off').props.onClick() // Off write fails
    await settle()
    lines = childTexts(r.render(props))
    expect(lines.some(l => l.includes('BTN:Follow global:true'))).toBe(true) // saved choice still Follow global
    expect(lines.some(l => l.startsWith('P:') && l.includes('Could not verify current global settings'))).toBe(true)
    expect(lines.some(l => l.includes('Turns are not exported'))).toBe(false)
    expect(lines.some(l => l.startsWith('P:') && l.includes('Paused'))).toBe(false)
    expect(lines.some(l => l.includes('Could not save the change'))).toBe(true) // error visible alongside unknown status
  })

  it('unverified inherited status takes priority over old Paused snapshot', async () => {
    env.updateAppOverrides.mockImplementation(async () => true)
    let calls = 0
    env.getConfigImpl = async () => {
      calls++
      return calls === 1 ? { success: true, data: globalCfg({ ...complete, enabled: true }) } : { success: false } // post-save fails
    }
    // globalNow after write initially has incomplete secret so isPaused true; unknown status must outrank it:
    env.getConfigImpl = async () => {
      calls++
      return calls === 1 ? { success: true, data: globalCfg({ ...complete, enabled: true, secretKey: '' }) } : { success: false }
    }
    const r = new Runner()
    env.currentOverride = true
    const props = { appId: 'dh-b', override: true as boolean | undefined, globalConfig: globalCfg({ ...complete, enabled: true, secretKey: '' }) }
    r.render(props)
    btnEl(r.render(props), 'Follow global').props.onClick() // savedChoice from prop override true? pre-save savedChoice prop override true; global incomplete -> value inherit nextEffective false -> no prompt, writes undefined
    await settle()
    await new Promise(res => setTimeout(res, 10))
    const lines = childTexts(r.render(props))
    expect(lines.some(l => l.startsWith('P:') && l.includes('Could not verify current global settings'))).toBe(true)
    expect(lines.some(l => l.startsWith('P:') && l.includes('Paused'))).toBe(false)
  })
})

describe('round-24 remote vs desktop settings guidance copy', () => {
  const incomplete = { enabled: true, baseUrl: '', publicKey: '', secretKey: '' }

  async function runMode(isRemoteMode: boolean, serverBackend: boolean) {
    env.isRemoteMode = isRemoteMode
    env.serverBackend = serverBackend
    env.getConfigImpl = async () => ({ success: true, data: globalCfg(incomplete) })
    const r = new Runner()
    env.currentOverride = false
    const props = { appId: 'dh-mode', override: false as boolean | undefined, globalConfig: globalCfg(incomplete) }
    r.render(props)
    btnEl(r.render(props), 'On').props.onClick()
    await settle()
    await new Promise(res => setTimeout(res, 10))
    return childTexts(r.render(props)).join('\n')
  }

  it('browser connected to desktop -> points to connected desktop Settings > Advanced in both hint and Paused status', async () => {
    const out = await runMode(true, false)
    expect(out).toContain('Settings > Advanced on the connected desktop first')
    expect(out).not.toContain('Set it in Settings > Advanced first.') // never points at missing local section

    const r = new Runner()
    const props = { appId: 'dh-mode-p', override: true, globalConfig: globalCfg(incomplete) }
    r.render(props)
    const pausedText = childTexts(r.render(props)).join('\n')
    expect(pausedText).toContain('Settings > Advanced on the connected desktop to resume export')
  })

  it('desktop client keeps current guidance', async () => {
    const out = await runMode(false, false)
    expect(out).toContain('Set it in Settings > Advanced first.')
    expect(out).not.toContain('on the connected desktop')
  })

  it('headless-server web client keeps current guidance', async () => {
    const out = await runMode(true, true)
    expect(out).toContain('Set it in Settings > Advanced first.')
    expect(out).not.toContain('on the connected desktop')
  })
})
