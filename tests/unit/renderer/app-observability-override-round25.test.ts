/**
 * Round 25–26 — AppObservabilityOverride status truthfulness across unrelated
 * model-list refreshes, reopening Advanced (remount), app record updates and
 * pending reads. No cache may override the app record or a fresh read.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const env = vi.hoisted(() => ({
  runner: null as any,
  updateAppOverrides: vi.fn(),
  confirm: vi.fn(),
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
const statusText = (tree: any) => domEls(tree).filter(e => e.type === 'p').map(e => [e.props.children].flat(Infinity).join('')).join(' | ')
const clickBtn = (r: Runner, props: any, label: string) => {
  domEls(r.render(props)).find(e => e.type === 'button' && [e.props.children].flat(Infinity).join('') === label).props.onClick()
}
const aria = (r: Runner, props: any, label: string) => domEls(r.render(props)).find(e => e.type === 'button' && [e.props.children].flat(Infinity).join('') === label)?.props['aria-pressed']
const settle = (ms = 10) => new Promise(r => setTimeout(r, ms))
const complete = { enabled: true, baseUrl: 'https://lf.example', publicKey: 'pk', secretKey: 'sk' }
const globalCfg = (lf: Record<string, unknown>, extra?: Record<string, unknown>) => ({ observability: { langfuse: lf }, ...(extra ?? {}) } as any)

beforeEach(() => {
  env.runner = new Runner()
  env.getConfig = null
  env.appGet = null
  env.updateAppOverrides.mockReset().mockResolvedValue(true)
  env.confirm.mockReset().mockResolvedValue(true)
})

describe('round-26 remount freshness: never let cached/initial snapshot claim unverified state', () => {
  it('saved Follow global -> verification failed -> close & reopen Advanced: never shows "Turns are not exported" without a successful read', async () => {
    env.getConfig = async () => ({ success: false, code: 'CONFIG_UNREADABLE' })
    env.appGet = async () => ({ success: true, data: { userOverrides: { observabilityEnabled: undefined } } })
    // First session: follow global write succeeds, post-save verification fails:
    const cachedOffProp = globalCfg({ ...complete, enabled: false })
    const r1 = new Runner()
    const p1 = { appId: 'dh-r26', override: true as boolean | undefined, globalConfig: cachedOffProp }
    r1.render(p1)
    clickBtn(r1, p1, 'Follow global')
    await settle(15)
    expect(statusText(r1.render(p1))).toContain('Could not verify current global settings')

    // Close & reopen Advanced: fresh component mount; store still has stale global Off prop, read on reopen also fails:
    const r2 = new Runner()
    const reopenProps = { appId: 'dh-r26', override: undefined as boolean | undefined, globalConfig: cachedOffProp }
    r2.render(reopenProps)
    const initialText = statusText(r2.render(reopenProps))
    expect(initialText).not.toContain('Turns are not exported') // unknown/pending, NOT stale Off claim
    expect(initialText).toContain('Checking current global observability status…')
    await settle(15) // mount verification read fails on reopen too
    const afterReadText = statusText(r2.render(reopenProps))
    expect(afterReadText).toContain('Could not verify current global settings') // stays unverified
    expect(afterReadText).not.toContain('Turns are not exported')
  })

  it('after verifying On, reopen with newer global Off on reopening -> status reflects global Off, not stale On', async () => {
    // Session 1 verified global On on Follow global:
    let serverGlobal = { ...complete, enabled: true }
    env.getConfig = async () => ({ success: true, data: globalCfg(serverGlobal) })
    const r1 = new Runner()
    const p1 = { appId: 'dh-26b', override: true as boolean | undefined, globalConfig: globalCfg(serverGlobal) }
    r1.render(p1)
    clickBtn(r1, p1, 'Follow global')
    await settle(15)
    expect(statusText(r1.render(p1))).toContain('turns are sent to the observability service') // verified On

    // Close control; reopen with newer global Off in prop AND server global Off:
    serverGlobal = { ...complete, enabled: false }
    const r2 = new Runner()
    const p2 = { appId: 'dh-26b', override: undefined as boolean | undefined, globalConfig: globalCfg(serverGlobal) }
    r2.render(p2)
    await settle(15) // mount verification read returns verified global Off
    const text = statusText(r2.render(p2))
    expect(text).not.toContain('turns are sent to the observability service') // no stale verified On claim
    expect(text).toContain('Turns are not exported for this digital human.') // reflects newer verified Off
  })

  it('app record override change is never masked by a previous session choice; Off stays a real write', async () => {
    const r1 = new Runner()
    const p1 = { appId: 'dh-app', override: true as boolean | undefined, globalConfig: globalCfg(complete) }
    r1.render(p1) // previously explicit On

    // Reopen with app record updated to Follow global (undefined):
    const r2 = new Runner()
    const p2 = { appId: 'dh-app', override: undefined as boolean | undefined, globalConfig: globalCfg(complete) }
    r2.render(p2)
    expect(aria(r2, p2, 'Follow global')).toBe(true) // uses latest app record, not cached true
    expect(aria(r2, p2, 'On')).toBe(false)

    clickBtn(r2, p2, 'Off')
    await settle(15)
    expect(env.updateAppOverrides).toHaveBeenCalledWith('dh-app', { observabilityEnabled: false }) // Off write issued, not a no-op
  })
})

describe('round-25/26 model-list copy refresh still preserves verified or unverified status', () => {
  it('inherited verified On survives a model-list-only refresh that copies old cached global Off settings', async () => {
    const cachedOffProp = globalCfg({ ...complete, enabled: false }) // store cached global Off
    env.getConfig = async () => ({ success: true, data: globalCfg({ ...complete, enabled: true }) }) // server global On verified
    const r = new Runner()
    const props = { appId: 'dh-m', override: undefined as boolean | undefined, globalConfig: cachedOffProp }
    r.render(props)
    await settle(15) // mount verification read verified server global On
    expect(statusText(r.render(props))).toContain('turns are sent to the observability service')

    const modelRefreshProps = { ...props, globalConfig: { ...cachedOffProp, aiSources: [{ id: 'new-model' }] } }
    r.render(modelRefreshProps) // new object identity, identical langfuse value key -> ignored
    r.render(modelRefreshProps)
    expect(statusText(r.render(modelRefreshProps))).toContain('turns are sent to the observability service')
    expect(statusText(r.render(modelRefreshProps))).not.toContain('Turns are not exported')
  })

  it('unverified inherited status also survives model-list copy refresh', async () => {
    env.getConfig = async () => ({ success: false, code: 'CONFIG_UNREADABLE' })
    const cachedOffProp = globalCfg({ ...complete, enabled: false })
    const r = new Runner()
    const props = { appId: 'dh-mu', override: undefined as boolean | undefined, globalConfig: cachedOffProp }
    r.render(props)
    await settle(15)
    expect(statusText(r.render(props))).toContain('Could not verify current global settings')
    const modelRefreshProps = { ...props, globalConfig: { ...cachedOffProp, aiSources: [{ id: 'm2' }] } }
    r.render(modelRefreshProps)
    r.render(modelRefreshProps)
    expect(statusText(r.render(modelRefreshProps))).toContain('Could not verify current global settings')
    expect(statusText(r.render(modelRefreshProps))).not.toContain('Turns are not exported')
  })
})

describe('round-25 pending reads never show failure before failure', () => {
  it('while post-save refresh is pending after Follow global commits, status is neutral pending; after verified result shows turns sent', async () => {
    let releasePost!: () => void
    const heldPost = new Promise<void>(r => { releasePost = r })
    let calls = 0
    env.getConfig = async () => {
      calls++
      if (calls === 1) return { success: true, data: globalCfg({ ...complete, enabled: true }) } // pre-save read
      await heldPost // post-save refresh (initial override true so no mount read)
      return { success: true, data: globalCfg({ ...complete, enabled: true }) }
    }
    env.appGet = async () => ({ success: true, data: { userOverrides: { observabilityEnabled: true } } })
    const r = new Runner()
    const props = { appId: 'dh-post', override: true as boolean | undefined, globalConfig: globalCfg({ ...complete, enabled: false }) }
    r.render(props)
    clickBtn(r, props, 'Follow global')
    await settle(15)
    const pendingText = statusText(r.render(props))
    expect(pendingText).toContain('Checking current global observability status…')
    expect(pendingText).not.toContain('Could not verify current global settings')
    releasePost()
    await settle(10)
    expect(statusText(r.render(props))).toContain('turns are sent to the observability service')
  })
})
