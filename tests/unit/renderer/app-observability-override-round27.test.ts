/**
 * Round 27 — inherited pending status finishes when a change supersedes the
 * mount read and its own write fails (no stuck "Checking…" with no read running).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const env = vi.hoisted(() => ({
  runner: null as any,
  updateAppOverrides: vi.fn(),
  getConfig: null as null | (() => Promise<any>),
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
    isRemoteMode: () => false,
    getConfig: () => env.getConfig ? env.getConfig() : Promise.resolve({ success: true, data: {} }),
    appGet: () => Promise.resolve({ success: true, data: { userOverrides: {} } }),
  },
}))
vi.mock('../../../src/renderer/stores/apps.store', () => ({
  useAppsStore: () => ({ updateAppOverrides: env.updateAppOverrides }),
}))
vi.mock('../../../src/renderer/hooks/useServerBackend', () => ({ useServerBackend: () => false }))
vi.mock('../../../src/renderer/hooks/useConfirmDialog', () => ({
  useConfirmDialog: () => ({ showConfirm: async () => true, DialogComponent: null }),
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
const text = (tree: any) => domEls(tree).filter(e => e.type === 'p').map(e => [e.props.children].flat(Infinity).join('')).join(' | ')
const btn = (r: Runner, props: any, label: string) => domEls(r.render(props)).find(e => e.type === 'button' && [e.props.children].flat(Infinity).join('') === label)
const settle = (ms = 10) => new Promise(r => setTimeout(r, ms))
const complete = { enabled: true, baseUrl: 'https://lf.example', publicKey: 'pk', secretKey: 'sk' }
const globalCfg = (lf: Record<string, unknown>) => ({ observability: { langfuse: lf } } as any)

beforeEach(() => {
  env.runner = new Runner()
  env.getConfig = null
  env.updateAppOverrides.mockReset().mockResolvedValue(true)
})

describe('round-27 pending inherited status resolves after superseding failed Off', () => {
  it('Follow global mount read HELD -> click Off -> Off write FAILS -> release held read: status becomes unverified (no stuck Checking) next to error; retry Off works', async () => {
    let releaseHeld!: () => void
    const held = new Promise<void>(r => { releaseHeld = r })
    env.getConfig = async () => { await held; return { success: true, data: globalCfg({ ...complete, enabled: true }) } }
    let offCalls = 0
    env.updateAppOverrides.mockImplementation(async (_id: string, patch: Record<string, unknown>) => {
      if (patch.observabilityEnabled === false) { offCalls++; return offCalls > 1 } // first Off fails, retry succeeds
      return true
    })
    const r = new Runner()
    const props = { appId: 'dh-stuck', override: undefined as boolean | undefined, globalConfig: globalCfg({ ...complete, enabled: true }) }
    r.render(props) // mount effect starts held getConfig read (initial status 'pending')
    r.render(props)
    expect(text(r.render(props))).toContain('Checking current global observability status…')

    btn(r, props, 'Off').props.onClick() // click Off while mount read held
    await settle(10) // Off write fails (seq bumped invalidating mount read)
    const afterFail = text(r.render(props))
    expect(afterFail).toContain('Could not save the change. Please try again.') // save error shown
    expect(afterFail).not.toContain('Checking current global observability status…') // NO stuck Checking with no read running
    expect(afterFail).toContain('Could not verify current global settings') // unverified shown instead

    releaseHeld() // release old invalidated mount read
    await settle(15)
    const afterRelease = text(r.render(props))
    expect(afterRelease).not.toContain('Checking current global observability status…')
    expect(afterRelease).toContain('Could not verify current global settings') // invalidated mount read did not clobber

    btn(r, props, 'Off').props.onClick() // retry Off (reviewer confirmed retry works — keep working)
    await settle(15)
    expect(offCalls).toBe(2)
    expect(text(r.render(props))).not.toContain('Could not save the change')
  })
})
