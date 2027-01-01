/**
 * Two-open-forms E2E at component→controller→saveConfig level:
 * each form's api.setConfig bridge invokes the REAL config.controller.updateConfig
 * against REAL config.service on a temp home. Verifies:
 * - Unchanged stale form never overwrites a newer destination saved by another form.
 * - Destination changed with a draft clears the old secret and saves the draft destination.
 * - Clear/change destination during recovery and switch-state separation.
 */

import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let homeDir = ''
vi.mock('node:os', async orig => {
  const real = await orig<typeof import('node:os')>()
  return { ...real, homedir: () => homeDir }
})
vi.mock('os', async orig => {
  const real = await orig<typeof import('os')>()
  return { ...real, homedir: () => homeDir }
})

const env = vi.hoisted(() => ({
  runner: null as any,
  confirm: vi.fn(),
  bridge: null as null | ((patch: any) => Promise<any>),
}))
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (value: any) => env.runner.state(value),
  useRef: (init: any) => env.runner.ref(init),
  useCallback: (fn: any) => fn,
  useEffect: (effect: any, deps?: any[]) => env.runner.effect(effect, deps),
}))
vi.mock('../../../src/renderer/i18n', () => ({
  useTranslation: () => ({ t: (text: string, values?: Record<string, unknown>) => text.replace(/\{\{(\w+)\}\}/g, (_, n) => String(values?.[n] ?? '')) }),
}))
vi.mock('../../../src/renderer/api', () => ({
  api: { setConfig: (patch: any) => env.bridge!(patch), getConfig: async () => ({ success: true, data: ctrl.updateConfig({}, undefined, true).data }) },
}))
vi.mock('../../../src/renderer/hooks/useConfirmDialog', () => ({
  useConfirmDialog: () => ({ showConfirm: env.confirm, DialogComponent: null }),
}))

import { ObservabilitySection } from '../../../src/renderer/components/settings/ObservabilitySection'
import type { HaloConfig } from '../../../src/renderer/types'

let svc: typeof import('../../../src/main/foundation/config.service')
let ctrl: typeof import('../../../src/main/controllers/config.controller')

beforeAll(async () => {
  homeDir = mkdtempSync(join(tmpdir(), 'obs-forms-home-'))
  svc = await import('../../../src/main/foundation/config.service')
  ctrl = await import('../../../src/main/controllers/config.controller')
})

class HookRunner {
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
  effect(fn: () => void, d?: any[]) {
    const i = this.index++
    const last = this.deps[i]
    const changed = !d || !last || d.length !== last.length || d.some((v, k) => v !== last[k])
    this.deps[i] = d ?? []
    if (changed) this.effects.push(fn)
  }
  render(component: () => any, props?: any) {
    this.index = 0
    this.effects = []
    env.runner = this
    const tree = component()
    for (const fn of this.effects.splice(0)) fn()
    void props
    return tree
  }
}

function nodes(tree: any): any[] {
  if (!tree || typeof tree !== 'object') return []
  if (typeof tree.type === 'function') return [tree, ...nodes(tree.type(tree.props))]
  return [tree, ...[tree.props?.children].flat(Infinity).flatMap(nodes)]
}
const textOf = (n: any): string => n && typeof n === 'object' ? [n.props?.children].flat(Infinity).map(c => typeof c === 'string' ? c : textOf(c)).join('') : ''

function mountForm(): { render: () => any; latest: () => any } {
  const runner = new HookRunner()
  let currentConfig = ctrl.updateConfig({}, undefined, true).data as HaloConfig
  const render = () => {
    const tree = runner.render(() => ObservabilitySection({
      config: currentConfig,
      setConfig: (c: HaloConfig) => { currentConfig = c },
    }) as any)
    return runner.render(() => ObservabilitySection({
      config: currentConfig,
      setConfig: (c: HaloConfig) => { currentConfig = c },
    }) as any)
  }
  // Open accordion once.
  const first = render()
  const openBtn = nodes(first).find(n => n.props?.['aria-controls'] === 'observability-panel')
  openBtn.props.onClick()
  const opened = render()
  void opened
  return { render, latest: () => currentConfig }
}

beforeEach(() => {
  env.confirm.mockReset().mockResolvedValue(true)
  env.bridge = async (patch: any) => ctrl.updateConfig(patch, undefined, true)
  svc.saveConfig({
    observability: { langfuse: { enabled: false, baseUrl: 'https://lf-a.example', publicKey: 'pk-a', secretKey: 'sk-a' } },
  } as never)
})

describe('two open forms through real controller + persistence', () => {
  it('unchanged older form never overwrites a newer destination saved by another form', async () => {
    const formB = mountForm() // stale form opened on lf-a
    const formA = mountForm()

    // Form A changes destination (draft baseUrl edited to lf-b, re-enter secret).
    let treeA = formA.render()
    const baseInputA = nodes(treeA).find(n => n.type === 'input' && n.props.placeholder?.startsWith('e.g.'))
    baseInputA.props.onChange({ target: { value: 'https://lf-b.example' } })
    treeA = formA.render()
    const secInputA = nodes(treeA).find(n => n.props.id === 'observability-secret-key')
    secInputA.props.onChange({ target: { value: 'sk-b' } })
    treeA = formA.render()
    nodes(treeA).find(n => n.type === 'button' && textOf(n).trim() === 'Save').props.onClick()
    await new Promise(r => setTimeout(r, 5))
    expect(svc.getConfig().observability?.langfuse?.baseUrl).toBe('https://lf-b.example')
    expect(svc.getConfig().observability?.langfuse?.secretKey).toBe('sk-b')

    // Form B (still holding lf-a in its untouched baseUrl state) edits only publicKey and Saves.
    let treeB = formB.render()
    const pkInputB = nodes(treeB).find(n => n.type === 'input' && n.props.placeholder?.startsWith('pk-lf'))
    pkInputB.props.onChange({ target: { value: 'pk-edited-by-b' } })
    treeB = formB.render()
    nodes(treeB).find(n => n.type === 'button' && textOf(n).trim() === 'Save').props.onClick()
    await new Promise(r => setTimeout(r, 5))

    // B's snapshot is still lf-a -> commit-time destination CAS REJECTS B's credential edit:
    const after = svc.getConfig().observability?.langfuse
    expect(after?.baseUrl).toBe('https://lf-b.example') // A's newer destination NOT clobbered
    expect(after?.secretKey).toBe('sk-b') // B's stale secret never sent
    expect(after?.publicKey).toBe('pk-a') // B's stale-snapshot publicKey edit refused on conflict
    // Draft kept in B's form despite conflict + refresh of config prop:
    expect(nodes(formB.render()).find(n => n.type === 'input' && n.props.placeholder?.startsWith('pk-lf')).props.value).toBe('pk-edited-by-b')

    // Fresh form loaded on destination B CAN edit publicKey and keeps B's destination & secret:
    const formC = mountForm()
    let treeC = formC.render()
    const pkC = nodes(treeC).find(n => n.type === 'input' && n.props.placeholder?.startsWith('pk-lf'))
    pkC.props.onChange({ target: { value: 'pk-fresh-c' } })
    treeC = formC.render()
    nodes(treeC).find(n => n.type === 'button' && textOf(n).trim() === 'Save').props.onClick()
    await new Promise(r => setTimeout(r, 5))
    const afterC = svc.getConfig().observability?.langfuse
    expect(afterC?.publicKey).toBe('pk-fresh-c') // fresh snapshot edit succeeds
    expect(afterC?.baseUrl).toBe('https://lf-b.example') // destination still B
  })

  it('changing destination with a draft while switch OFF clears old secret and saves; while switch ON without secret refuses cleanly', async () => {
    // 1) Switch OFF: draft destination change saves new destination, clears old secret, keeps switch OFF.
    svc.saveConfig({ observability: { langfuse: { enabled: false } } } as never)
    const form = mountForm()
    let tree = form.render()
    const baseInput = nodes(tree).find(n => n.type === 'input' && n.props.placeholder?.startsWith('e.g.'))
    baseInput.props.onChange({ target: { value: 'https://lf-new.example' } })
    tree = form.render()
    nodes(tree).find(n => n.type === 'button' && textOf(n).trim() === 'Save').props.onClick()
    await new Promise(r => setTimeout(r, 5))
    let saved = svc.getConfig().observability?.langfuse
    expect(saved?.baseUrl).toBe('https://lf-new.example')
    expect(saved?.secretKey).toBe('')
    expect(saved?.enabled).toBe(false)

    // 2) Switch ON + change destination without new secret: refused with inline alert, nothing overwritten.
    svc.saveConfig({ observability: { langfuse: { enabled: true, secretKey: 'sk-current' } } } as never)
    const form2 = mountForm()
    let tree2 = form2.render()
    nodes(tree2).find(n => n.type === 'input' && n.props.placeholder?.startsWith('e.g.')).props.onChange({ target: { value: 'https://lf-other.example' } })
    tree2 = form2.render()
    nodes(tree2).find(n => n.type === 'button' && textOf(n).trim() === 'Save').props.onClick()
    await new Promise(r => setTimeout(r, 5))
    saved = svc.getConfig().observability?.langfuse
    expect(saved?.baseUrl).toBe('https://lf-new.example') // refused — destination untouched
    expect(saved?.secretKey).toBe('sk-current') // refused — secret untouched
  })
})

describe('refresh and retry in the SAME form never retarget draft via background refresh', () => {
  it('after conflict + background refresh, retry in the same form still uses the reviewed snapshot and cannot clobber new destination', async () => {
    const patches: any[] = []
    // Bridge wraps real controller to also expose getConfig refresh.
    env.bridge = async (patch: any) => {
      patches.push(patch)
      return ctrl.updateConfig(patch, undefined, true)
    }
    svc.saveConfig({ observability: { langfuse: { enabled: true } } } as never) // global switch On at baseUrl lf-a
    const formB = mountForm() // form B loads reviewed destination lf-a

    // Form A changes destination on server to lf-b with secret sk-b.
    ctrl.updateConfig({ observability: { langfuse: { baseUrl: 'https://lf-b.example', secretKey: 'sk-b' } } }, undefined, true)

    // Form B edits publicKey (destination-dependent edit under reviewed snapshot lf-a).
    let tree = formB.render()
    nodes(tree).find(n => n.type === 'input' && n.props.placeholder?.startsWith('pk-lf')).props.onChange({ target: { value: 'pk-draft-B' } })
    tree = formB.render()
    nodes(tree).find(n => n.type === 'button' && textOf(n).trim() === 'Save').props.onClick()
    await new Promise(r => setTimeout(r, 10))

    // Allow background refresh promise to resolve + apply config prop to form B.
    await new Promise(r => setTimeout(r, 10))
    expect(patches[0]?.observability?.expectedDestination).toBe(JSON.stringify(['langfuse', 'https://lf-a.example']))

    // RETRY IN THE SAME FORM (no remount): trigger background refresh first if pending, then Save again.
    tree = formB.render()
    nodes(tree).find(n => n.type === 'button' && textOf(n).trim() === 'Save').props.onClick()
    await new Promise(r => setTimeout(r, 10))

    expect(patches.length).toBeGreaterThanOrEqual(2)
    // Retry's expectedDestination is STILL the reviewed snapshot (lf-a) — NOT retargeted to refreshed lf-b!
    expect(patches[1]?.observability?.expectedDestination).toBe(JSON.stringify(['langfuse', 'https://lf-a.example']))
    // Server destination lf-b was NOT clobbered by stale form retry.
    const after = svc.getConfig().observability?.langfuse
    expect(after?.baseUrl).toBe('https://lf-b.example')
    expect(after?.publicKey).toBe('pk-a')

    // Enable-conflict with NO field touched (touched = {}) -> empty Save must NOT resolve conflict:
    const enablePatches: any[] = []
    env.bridge = async (patch: any) => { enablePatches.push(patch); return ctrl.updateConfig(patch, undefined, true) }
    svc.saveConfig({ observability: { langfuse: { enabled: false } } } as never)
    const formF = mountForm() // loads global Off, enabled=false
    svc.saveConfig({ observability: { langfuse: { baseUrl: 'https://lf-c.example', secretKey: 'sk-c' } } } as never) // another client changes destination
    const treeF0 = formF.render()
    switchIn(treeF0).props.onCheckedChange(true) // enable attempt under reviewed snapshot -> conflict!
    await new Promise(r => setTimeout(r, 15))
    expect(enablePatches.length).toBe(1)
    expect(nodes(formF.render()).find(n => textOf(n) === 'Use latest destination')).toBeTruthy()
    const treeFNoEdit = formF.render()
    nodes(treeFNoEdit).find(n => n.type === 'button' && textOf(n).trim() === 'Save').props.onClick() // ordinary Save with NO edits
    await new Promise(r => setTimeout(r, 10))
    expect(enablePatches.length).toBe(1) // empty Save sent NOTHING — did not move baseline or resolve conflict
    expect(nodes(formF.render()).find(n => textOf(n) === 'Use latest destination')).toBeTruthy() // conflict state still held

    // Also verify pending secret edit / removal on formF is dropped when adopting latest destination:
    let treeSecret = formF.render()
    const secInput = nodes(treeSecret).find(n => n.props?.id === 'observability-secret-key')
    if (secInput) secInput.props.onChange({ target: { value: 'stale-secret-draft' } })

    // 'Use latest destination' button is REQUIRED (not optional) on formF:
    const useLatestF = nodes(formF.render()).find(n => textOf(n) === 'Use latest destination')
    expect(useLatestF).toBeTruthy()
    useLatestF.props.onClick()
    let afterAdopt = formF.render()
    expect(nodes(afterAdopt).find(n => textOf(n) === 'Use latest destination')).toBeUndefined() // button gone after adopting
    // New secret draft was cleared by adoption (password input value empty):
    const secAfter = nodes(afterAdopt).find(n => n.props?.id === 'observability-secret-key')
    expect(secAfter.props.value).toBe('')

    // Fresh edit + Save on formF now succeeds on server lf-c with baseline lf-c (persisted result):
    nodes(afterAdopt).find(n => n.type === 'input' && n.props.placeholder?.startsWith('pk-lf')).props.onChange({ target: { value: 'pk-after-adopt' } })
    const beforeFinalSave = formF.render()
    nodes(beforeFinalSave).find(n => n.type === 'button' && textOf(n).trim() === 'Save').props.onClick()
    await new Promise(r => setTimeout(r, 10))
    expect(svc.getConfig().observability?.langfuse?.baseUrl).toBe('https://lf-c.example')
    expect(svc.getConfig().observability?.langfuse?.publicKey).toBe('pk-after-adopt')
  })

  it('turn-off is independent of conflict drafts', async () => {
    const formB = mountForm()
    svc.saveConfig({ observability: { langfuse: { baseUrl: 'https://lf-b.example', secretKey: 'sk-b' } } } as never)
    let tree = formB.render()
    nodes(tree).find(n => n.type === 'input' && n.props.placeholder?.startsWith('pk-lf')).props.onChange({ target: { value: 'pk-x' } })
    tree = formB.render()
    switchIn(tree).props.onCheckedChange(false)
    await new Promise(r => setTimeout(r, 5))
    expect(svc.getConfig().observability?.langfuse?.enabled).toBe(false) // turned off despite stale draft
    expect(svc.getConfig().observability?.langfuse?.baseUrl).toBe('https://lf-b.example') // destination untouched
  })
})

function switchIn(tree: any) {
  return nodes(tree).find(n => n.props && typeof n.props.onCheckedChange === 'function')
}

describe('conflict refresh failure keeps draft and allows retry; adoption only after verified load', () => {
  it('refresh failure (configEpoch -1 unreadable or success:false) keeps draft, shows Retry instead of Use latest, retry succeeds later then adopts cleanly', async () => {
    let failRefresh = true
    let getConfigCalls = 0
    const ctrlModule = ctrl
    // Override api.getConfig via a controllable bridge? Mock api.getConfig is static above — use vi.doMock? Instead temporarily re-stub api.getConfig:
    const apiMod = await import('../../../src/renderer/api')
    const origGetConfig = (apiMod.api as any).getConfig
    ;(apiMod.api as any).getConfig = async () => {
      getConfigCalls += 1
      if (failRefresh) return { success: true, configEpoch: -1, data: ctrlModule.updateConfig({}, undefined, true).data } // unreadable fallback -> not verified
      return { success: true, data: ctrlModule.updateConfig({}, undefined, true).data }
    }
    try {
      svc.saveConfig({ observability: { langfuse: { enabled: true } } } as never)
      const form = mountForm() // loads lf-a baseline
      ctrl.updateConfig({ observability: { langfuse: { baseUrl: 'https://lf-b.example', secretKey: 'sk-b' } } }, undefined, true) // server moved to lf-b
      let tree = form.render()
      nodes(tree).find(n => n.type === 'input' && n.props.placeholder?.startsWith('pk-lf')).props.onChange({ target: { value: 'pk-keep-draft' } })
      tree = form.render()
      nodes(tree).find(n => n.type === 'button' && textOf(n).trim() === 'Save').props.onClick() // conflicts
      await new Promise(r => setTimeout(r, 15))

      tree = form.render()
      // Use latest destination button must NOT appear on failed refresh; Retry button MUST appear; draft kept:
      expect(nodes(tree).find(n => textOf(n) === 'Use latest destination')).toBeUndefined()
      const retryBtn = nodes(tree).find(n => textOf(n) === 'Retry loading latest destination')
      expect(retryBtn).toBeTruthy()
      expect(nodes(tree).find(n => n.type === 'input' && n.props.placeholder?.startsWith('pk-lf')).props.value).toBe('pk-keep-draft')
      // Clicking Retry while still failing keeps draft:
      retryBtn.props.onClick()
      await new Promise(r => setTimeout(r, 10))
      tree = form.render()
      expect(nodes(tree).find(n => textOf(n) === 'Use latest destination')).toBeUndefined()
      expect(nodes(tree).find(n => n.type === 'input' && n.props.placeholder?.startsWith('pk-lf')).props.value).toBe('pk-keep-draft')

      // Refresh succeeds later -> Use latest destination appears; adopting uses loaded lf-b (not stale lf-a):
      failRefresh = false
      retryBtn.props.onClick()
      await new Promise(r => setTimeout(r, 10))
      tree = form.render()
      const adoptBtn = nodes(tree).find(n => textOf(n) === 'Use latest destination')
      expect(adoptBtn).toBeTruthy()
      adoptBtn.props.onClick()
      tree = form.render()
      expect(nodes(tree).find(n => n.type === 'input' && n.props.placeholder?.startsWith('e.g.')).props.value).toBe('https://lf-b.example') // visible shows loaded lf-b, not old URL
      expect(getConfigCalls).toBeGreaterThanOrEqual(2) // failure + retry happened
      expect(origGetConfig).toBeTruthy()
    } finally {
      ;(apiMod.api as any).getConfig = origGetConfig
    }
  })
})
