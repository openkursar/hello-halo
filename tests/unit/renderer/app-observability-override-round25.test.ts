/**
 * Round 25 — unrelated model-list refreshes (store copies stale cached global
 * settings into a new object) and panel remounts (reopening Advanced) preserve
 * latest verified export state (or unknown); pending reads show neutral status,
 * never failure text before failure. Self-contained hook runner.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const env = vi.hoisted(() => ({
  runner: null as any,
  updateAppOverrides: vi.fn(),
  getConfig: null as null | (() => Promise<any>),
  appGet: null as null | (() => Promise<any>),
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
    appGet: () => env.appGet ? env.appGet() : Promise.resolve({ success: true, data: { userOverrides: {} } }),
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
import { __resetObservabilityVerifiedCacheForTests } from '../../../src/renderer/components/apps/observability-verified-cache'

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
const allText = (tree: any) => domEls(tree).filter(e => e.type === 'p').map(e => [e.props.children].flat(Infinity).join('')).join(' | ')
const clickBtn = (r: Runner, props: any, label: string) => {
  const b = domEls(r.render(props)).find(e => e.type === 'button' && [e.props.children].flat(Infinity).join('') === label)
  b.props.onClick()
}
const aria = (r: Runner, props: any, label: string) => domEls(r.render(props)).find(e => e.type === 'button' && [e.props.children].flat(Infinity).join('') === label)?.props['aria-pressed']
const settle = (ms = 5) => new Promise(r => setTimeout(r, ms))
const complete = { enabled: true, baseUrl: 'https://lf.example', publicKey: 'pk', secretKey: 'sk' }
const globalCfg = (lf: Record<string, unknown>, extra?: Record<string, unknown>) => ({ observability: { langfuse: lf }, ...(extra ?? {}) } as any)

beforeEach(() => {
  __resetObservabilityVerifiedCacheForTests()
  env.runner = new Runner()
  env.getConfig = null
  env.appGet = null
  env.updateAppOverrides.mockReset().mockResolvedValue(true)
})

describe('round-25 preserve verified export state across model-list refreshes and remounts', () => {
  it('cached Off + server enabled on desktop -> Follow global verified On -> model-list refresh copies cached Off: still says turns sent; survives reopening Advanced remount', async () => {
    const cachedOffGlobal = globalCfg({ ...complete, enabled: false }) // remote store's stale cached global Off
    let serverSavedOverride: boolean | undefined = true // individually enabled initially
    env.updateAppOverrides.mockImplementation(async (_id: string, patch: Record<string, unknown>) => {
      serverSavedOverride = patch.observabilityEnabled as boolean | undefined
      return true
    })
    env.getConfig = async () => ({ success: true, data: globalCfg({ ...complete, enabled: true }) }) // desktop already enabled global On on server
    env.appGet = async () => ({ success: true, data: { userOverrides: { observabilityEnabled: serverSavedOverride } } })

    const r1 = new Runner()
    const props1 = { appId: 'dh-x', override: true as boolean | undefined, globalConfig: cachedOffGlobal }
    r1.render(props1)
    clickBtn(r1, props1, 'Follow global')
    await settle(15)
    expect(aria(r1, props1, 'Follow global')).toBe(true)
    expect(allText(r1.render(props1))).toContain('turns are sent to the observability service') // read-back verified export On

    // Refresh JUST the model list: app.store copies old cached settings and replaces only aiSources (new object, same cached Off langfuse):
    const modelRefreshProps = { ...props1, override: serverSavedOverride, globalConfig: { ...cachedOffGlobal, aiSources: [{ id: 'new-model' }] } }
    r1.render(modelRefreshProps) // triggers useEffect([propLangfuseKey]) — key unchanged -> must NOT overwrite verified state
    r1.render(modelRefreshProps)
    expect(aria(r1, modelRefreshProps, 'Follow global')).toBe(true)
    const afterRefreshText = allText(r1.render(modelRefreshProps))
    expect(afterRefreshText).toContain('turns are sent to the observability service')
    expect(afterRefreshText).not.toContain('Turns are not exported')

    // Close & reopen Advanced -> control REMOUNTS with fresh hook state (store still has stale cached global Off):
    const rRemount = new Runner()
    const remountProps = { appId: 'dh-x', override: undefined as boolean | undefined, globalConfig: cachedOffGlobal }
    rRemount.render(remountProps)
    const remountTree = rRemount.render(remountProps)
    expect(aria(rRemount, remountProps, 'Follow global')).toBe(true)
    expect(allText(remountTree)).toContain('turns are sent to the observability service') // latest verified export state preserved
    expect(allText(remountTree)).not.toContain('Turns are not exported')
  })

  it('model-list refresh also preserves an unverified status instead of replacing it with cached Off claim', async () => {
    const cachedOffGlobal = globalCfg({ ...complete, enabled: false })
    let getCalls = 0
    env.getConfig = async () => {
      getCalls++
      return getCalls === 1 ? { success: true, data: globalCfg({ ...complete, enabled: false }) } : { success: false, code: 'CONFIG_UNREADABLE' } // post-save refresh fails
    }
    env.appGet = async () => ({ success: true, data: { userOverrides: { observabilityEnabled: true } } })
    const r = new Runner()
    const props = { appId: 'dh-y', override: true as boolean | undefined, globalConfig: cachedOffGlobal }
    r.render(props)
    clickBtn(r, props, 'Follow global')
    await settle(15)
    expect(allText(r.render(props))).toContain('Could not verify current global settings')

    const modelRefreshProps = { ...props, override: undefined as boolean | undefined, globalConfig: { ...cachedOffGlobal, aiSources: [{ id: 'm2' }] } }
    r.render(modelRefreshProps)
    r.render(modelRefreshProps)
    const textAfter = allText(r.render(modelRefreshProps))
    expect(textAfter).toContain('Could not verify current global settings')
    expect(textAfter).not.toContain('Turns are not exported')
  })
})

describe('round-25 pending reads never show failure before failure', () => {
  it('while pre-save getConfig is still pending, status is neutral pending (not Could not verify); after failure shows unverified', async () => {
    let releaseRead!: () => void
    const slowRead = new Promise<void>(r => { releaseRead = r })
    env.getConfig = async () => { await slowRead; return { success: false } }
    const r = new Runner()
    const props = { appId: 'dh-p', override: true as boolean | undefined, globalConfig: globalCfg(complete) }
    r.render(props)
    clickBtn(r, props, 'Follow global')
    await settle(5)
    const pendingText = allText(r.render(props))
    expect(pendingText).not.toContain('Could not verify current global settings') // no failure text before it fails

    releaseRead()
    await settle(10)
    expect(allText(r.render(props))).toContain('Could not verify current global settings') // now failed -> unverified shown
  })

  it('while post-save refresh is pending after Follow global commits, status is neutral pending (not failure, not stale Off)', async () => {
    let releasePost!: () => void
    const heldPost = new Promise<void>(r => { releasePost = r })
    let calls = 0
    env.getConfig = async () => {
      calls++
      if (calls === 1) return { success: true, data: globalCfg({ ...complete, enabled: true }) }
      await heldPost
      return { success: true, data: globalCfg({ ...complete, enabled: true }) }
    }
    env.appGet = async () => ({ success: true, data: { userOverrides: { observabilityEnabled: true } } })
    const r = new Runner()
    const props = { appId: 'dh-post', override: true as boolean | undefined, globalConfig: globalCfg({ ...complete, enabled: false }) }
    r.render(props)
    clickBtn(r, props, 'Follow global')
    await settle(15) // write committed; post-save read held
    const pendingText = allText(r.render(props))
    expect(pendingText).toContain('Checking current global observability status…')
    expect(pendingText).not.toContain('Could not verify current global settings')
    expect(pendingText).not.toContain('Turns are not exported')
    releasePost()
    await settle(10)
    expect(allText(r.render(props))).toContain('turns are sent to the observability service')
  })
})
