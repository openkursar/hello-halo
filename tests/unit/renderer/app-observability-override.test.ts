import { __resetObservabilityVerifiedCacheForTests } from '../../../src/renderer/components/apps/observability-verified-cache'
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
  appGet: null as null | (() => Promise<any>),
  currentOverride: undefined as boolean | undefined,
  lastGlobal: undefined as any,
  isRemoteMode: false,
  serverBackend: false,
}))

vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (value: any) => env.runner.state(value),
  useCallback: (fn: any) => fn,
  useRef: (init: any) => env.runner.ref(init),
  useEffect: (fn: any, deps?: any[]) => env.runner.effect(fn, deps),
}))
vi.mock('../../../src/renderer/i18n', () => ({
  useTranslation: () => ({ t: (text: string, values?: Record<string, unknown>) => text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? '')) }),
}))
vi.mock('../../../src/renderer/api', () => ({
  api: {
    getConfig: () => env.getConfig ? env.getConfig() : Promise.resolve({ success: true, data: env.lastGlobal }),
    appGet: () => env.appGet ? env.appGet() : Promise.resolve({ success: true, data: { userOverrides: { observabilityEnabled: env.currentOverride } } }),
    isRemoteMode: () => env.isRemoteMode,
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

class ComponentRunner {
  values: any[] = []
  deps: any[][] = []
  effects: Array<() => void> = []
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
  effect(fn: () => void, deps?: any[]) {
    const index = this.index++
    const last = this.deps[index]
    const changed = !deps || !last || deps.length !== last.length || deps.some((v, k) => v !== last[k])
    this.deps[index] = deps ?? []
    if (changed) this.effects.push(fn)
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

function renderOverride(props: any) {
  env.currentOverride = arguments[0]?.override ?? props.override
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
  __resetObservabilityVerifiedCacheForTests()
  env.runner = new ComponentRunner()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  env.getConfig = null
  env.appGet = null
  env.currentOverride = undefined
  env.isRemoteMode = false
  env.serverBackend = false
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

describe('round-17 coherent selection/status from one committed state, prop reconciliation and unreadable fallback', () => {
  it('Follow global confirmed with delayed parent refresh: selection shows Follow global AND status uses fresh global switch + connection readiness', async () => {
    // Open panel before connection is configured; global switch already On on server.
    const initialProps = { appId: 'dh-9', override: undefined, globalConfig: globalConfig({ ...complete, enabled: true, secretKey: '' }) }
    renderOverride(initialProps)
    // Complete & enable elsewhere -> choose Follow global (already inherit? make explicit Off first):
    const offProps = { ...initialProps, override: false as boolean | undefined }
    env.runner.render(offProps)
    const serverGlobal = { ...complete, enabled: true } // complete and enabled elsewhere
    env.getConfig = async () => ({ success: true, data: globalConfig(serverGlobal) })

    btn(env.runner.render(offProps), 'Follow global').props.onClick()
    await settle()
    // write succeeded (updateAppOverrides resolved true); parent props NOT refreshed yet (delayed):
    const tree = env.runner.render(offProps)
    // Selection highlight matches committed choice (Follow global aria-pressed true, Off false):
    expect(btn(tree, 'Follow global').props['aria-pressed']).toBe(true)
    expect(btn(tree, 'Off').props['aria-pressed']).toBe(false)
    expect(textOf(tree)).toContain('are sent to the observability service')

    // Now test cleared connection on fresh server: fresh global enabled but secret cleared -> Paused, never "are sent".
    const freshUnconfigured = { ...complete, enabled: true, secretKey: '' }
    env.getConfig = async () => ({ success: true, data: globalConfig(freshUnconfigured) })
    btn(env.runner.render(offProps), 'Off').props.onClick()
    await settle()
    btn(env.runner.render(offProps), 'Follow global').props.onClick()
    await settle()
    const afterClearTree = env.runner.render(offProps)
    expect(btn(afterClearTree, 'Follow global').props['aria-pressed']).toBe(true)
    expect(textOf(afterClearTree)).toContain('Paused')
    expect(textOf(afterClearTree)).not.toContain('are sent to the observability service')
  })

  it('reconciles subsequent prop updates (later global switch change updates inherited status and selection)', async () => {
    const props1 = { appId: 'dh-9', override: undefined as boolean | undefined, globalConfig: globalConfig({ ...complete, enabled: false }) }
    renderOverride(props1)
    expect(textOf(env.runner.render(props1))).toContain('Turns are not exported')
    // Later parent delivers global switch turned On by another client:
    const props2 = { ...props1, globalConfig: globalConfig({ ...complete, enabled: true }) }
    env.runner.render(props2)
    const after = env.runner.render(props2)
    expect(btn(after, 'Follow global').props['aria-pressed']).toBe(true)
    expect(textOf(after)).toContain('are sent to the observability service')
  })

  it('unreadable fallback (configEpoch: -1 with default enabled:false data) is NOT treated as verified Off — refuses enabling and refuses silent unconfirmed Follow global', async () => {
    const unreadableResponse = { success: true, configEpoch: -1, data: globalConfig({ ...complete, enabled: false }) }
    env.getConfig = async () => unreadableResponse
    // Follow global from explicit Off: fallback says enabled:false -> without check would skip prompt & write inherit; must refuse.
    const props = { appId: 'dh-9', override: false, globalConfig: globalConfig({ ...complete, enabled: true }) }
    renderOverride(props)
    btn(env.runner.render(props), 'Follow global').props.onClick()
    await settle()
    expect(env.confirm).not.toHaveBeenCalled()
    expect(env.updateAppOverrides).not.toHaveBeenCalled()
    expect(alertsIn(env.runner.render(props)).join(' ')).toContain('Could not verify current global settings')
  })
})

describe('round-18 choice race guard and actual saved choice from another client', () => {
  it('delayed Follow global read superseded by Off: final PERSISTED choice is Off (older inheritance write never lands)', async () => {
    let releaseRead!: () => void
    const slowRead = new Promise<void>(r => { releaseRead = r })
    let persisted: boolean | undefined = true // initial override On
    env.updateAppOverrides.mockImplementation(async (_id: string, patch: Record<string, unknown>) => {
      persisted = (patch.observabilityEnabled as boolean | undefined)
      return true
    })
    env.getConfig = async () => { await slowRead; return { success: true, data: globalConfig({ ...complete, enabled: true }) } }
    const props = { appId: 'dh-9', override: true as boolean | undefined, globalConfig: globalConfig(complete) }
    renderOverride(props)
    btn(env.runner.render(props), 'Follow global').props.onClick() // starts slow read (seq 1)
    await new Promise(r => setTimeout(r, 5))
    btn(env.runner.render(props), 'Off').props.onClick() // seq 2 -> writes Off immediately
    await settle()
    expect(persisted).toBe(false) // Off written

    releaseRead() // slow read resolves later (fresh global On)
    await new Promise(r => setTimeout(r, 20)) // allow microtasks/timers to run any stale continuation
    expect(persisted).toBe(false) // final PERSISTED choice still Off — stale inheritance write did NOT land
    expect(env.confirm).not.toHaveBeenCalled() // no unconfirmed stale prompt either
    expect(btn(env.runner.render(props), 'Off').props['aria-pressed']).toBe(true)
  })

  it('superseded during confirmation: Off clicked while On confirm open wins even when confirm later resolves true', async () => {
    let answerConfirm!: (v: boolean) => void
    env.confirm.mockImplementation(() => new Promise<boolean>(r => { answerConfirm = r }))
    let persisted: boolean | undefined = undefined // initial Follow global (Off active? Follow global active)
    env.updateAppOverrides.mockImplementation(async (_id: string, patch: Record<string, unknown>) => {
      persisted = patch.observabilityEnabled as boolean | undefined
      return true
    })
    env.getConfig = async () => ({ success: true, data: globalConfig({ ...complete, enabled: false }) }) // global Off -> On is off->on transition
    const props = { appId: 'dh-9', override: undefined as boolean | undefined, globalConfig: globalConfig({ ...complete, enabled: false }) }
    renderOverride(props)
    btn(env.runner.render(props), 'On').props.onClick() // seq 1 -> opens confirmation (Off -> On)
    await new Promise(r => setTimeout(r, 10))
    expect(env.confirm).toHaveBeenCalledTimes(1)
    btn(env.runner.render(props), 'Off').props.onClick() // seq 2 -> user clicks Off while prompt is open
    await settle()
    expect(persisted).toBe(false) // Off persisted immediately
    answerConfirm(true) // user later clicks Enable on stale prompt
    await settle()
    expect(persisted).toBe(false) // stale On write ABORTED — final persisted choice is Off
    expect(btn(env.runner.render(props), 'Off').props['aria-pressed']).toBe(true)
  })

  it('Follow global superseded by another choice while confirmation open -> stale confirm never writes', async () => {
    let answerConfirm!: (v: boolean) => void
    env.confirm.mockImplementation(() => new Promise<boolean>(r => { answerConfirm = r }))
    let persisted: boolean | undefined = false
    env.updateAppOverrides.mockImplementation(async (_id: string, patch: Record<string, unknown>) => {
      persisted = patch.observabilityEnabled as boolean | undefined
      return true
    })
    env.getConfig = async () => ({ success: true, data: globalConfig({ ...complete, enabled: true }) })
    const props = { appId: 'dh-9', override: false as boolean | undefined, globalConfig: globalConfig({ ...complete, enabled: true }) }
    renderOverride(props)
    btn(env.runner.render(props), 'Follow global').props.onClick() // seq 1, opens prompt (already On? override false vs global true -> currentEffectiveNow false -> prompts)
    await new Promise(r => setTimeout(r, 10))
    expect(env.confirm).toHaveBeenCalledTimes(1)
    // A newer external override change from props bumps seq:
    const newProps = { ...props, override: true as boolean | undefined }
    renderOverride(newProps)
    answerConfirm(true)
    await settle()
    expect(persisted).not.toBe(undefined) // initial false untouched by stale confirmation (no undefined inherit write)
    expect(persisted).toBe(false)
  })

  it('checks ACTUAL SAVED choice on server (appGet) for off→on confirmation when another client changed it', async () => {
    // Local prop says override On (true), but server has explicit Off (false) set by another client; global On:
    env.appGet = async () => ({ success: true, data: { userOverrides: { observabilityEnabled: false } } })
    const props = { appId: 'dh-9', override: true as boolean | undefined, globalConfig: globalConfig(complete) }
    renderOverride(props)
    // Choose 'on'? active guard uses committedChoice prop (true) -> choose Follow global ('inherit', not active since override true):
    // savedChoice from server is false (Off), freshGlobal true -> Follow global turns effective Off->On -> MUST prompt!
    btn(env.runner.render(props), 'Follow global').props.onClick()
    await settle()
    expect(env.confirm).toHaveBeenCalledTimes(1)
  })
})


describe('round-19 last choice Off through write completion and unverified app read', () => {
  it('start Off -> confirm Follow global (write in flight) -> click Off while Off looks selected -> final PERSISTED choice is Off', async () => {
    let persisted: boolean | undefined = false
    let releaseFirstWrite!: (v: boolean) => void
    let firstWriteStarted = false
    const completedOrder: string[] = []
    env.updateAppOverrides.mockImplementation((_id: string, patch: Record<string, unknown>) => {
      if (patch.observabilityEnabled === undefined && !firstWriteStarted) {
        firstWriteStarted = true
        return new Promise<boolean>(r => {
          releaseFirstWrite = (v: boolean) => {
            persisted = undefined // Follow global persisted on server by write 1
            completedOrder.push('inherit')
            r(v)
          }
        })
      }
      const val = patch.observabilityEnabled as boolean | undefined
      persisted = val
      completedOrder.push(String(val))
      return Promise.resolve(true)
    })
    env.confirm.mockResolvedValue(true)
    env.getConfig = async () => ({ success: true, data: globalConfig({ ...complete, enabled: true }) })
    const props = { appId: 'dh-9', override: false as boolean | undefined, globalConfig: globalConfig({ ...complete, enabled: false }) }
    renderOverride(props)
    // Click Follow global -> reads global (On) -> confirms -> write 1 starts and suspends:
    btn(env.runner.render(props), 'Follow global').props.onClick()
    await new Promise(r => setTimeout(r, 10))
    expect(firstWriteStarted).toBe(true)
    expect(env.confirm).toHaveBeenCalledTimes(1)
    // While write 1 still pending (and Off looks selected in state), click Off:
    btn(env.runner.render(props), 'Off').props.onClick()
    await settle()
    // Release write 1 so its inheritance lands on server first; Off queued write runs after:
    releaseFirstWrite(true)
    await new Promise(r => setTimeout(r, 20))
    expect(completedOrder).toEqual(['inherit', 'false']) // Off write executed AFTER older write on server
    expect(persisted).toBe(false) // final PERSISTED choice is Off, even though previous write had already started
    expect(btn(env.runner.render(props), 'Off').props['aria-pressed']).toBe(true)
  })

  it('unsuccessful app read (appGet success:false) is unverified: no write, hint shown, activation confirmation preserved', async () => {
    let persistedCalls = 0
    env.updateAppOverrides.mockImplementation(async () => { persistedCalls++; return true })
    env.appGet = async () => ({ success: false, error: 'unavailable' })
    const props = { appId: 'dh-9', override: false as boolean | undefined, globalConfig: globalConfig(complete) }
    renderOverride(props)
    btn(env.runner.render(props), 'On').props.onClick()
    await settle()
    expect(persistedCalls).toBe(0) // unverified saved choice -> no write
    expect(env.confirm).not.toHaveBeenCalled() // never confirms based on unverified state
    expect(alertsIn(env.runner.render(props)).join(' ').length).toBeGreaterThan(0) // unverified hint surfaced
  })
})

describe('round-20 truthful saved state and retryable failed/cancelled flows', () => {
  it('start On -> Off write FAILS: Off is NOT reported as saved, and clicking Off a second time RETRIES and persists Off', async () => {
    let persisted: boolean | undefined = true
    let offAttempts = 0
    env.updateAppOverrides.mockImplementation(async (_id: string, patch: Record<string, unknown>) => {
      if (patch.observabilityEnabled === false) {
        offAttempts++
        if (offAttempts === 1) return false // first Off write fails on server
      }
      persisted = patch.observabilityEnabled as boolean | undefined
      return true
    })
    const props = { appId: 'dh-1', override: true as boolean | undefined, globalConfig: globalConfig(complete) }
    renderOverride(props)
    btn(env.runner.render(props), 'Off').props.onClick()
    await settle()
    expect(offAttempts).toBe(1)
    expect(persisted).toBe(true) // Off NOT saved on server
    expect(btn(env.runner.render(props), 'On').props['aria-pressed']).toBe(true) // truthful: still shows saved On alongside error

    // Second click on Off must NOT be blocked as "already active":
    btn(env.runner.render(props), 'Off').props.onClick()
    await settle()
    expect(offAttempts).toBe(2) // retried!
    expect(persisted).toBe(false) // second Off write persisted
    expect(btn(env.runner.render(props), 'Off').props['aria-pressed']).toBe(true)
  })

  it('cancelling On confirmation releases pending choice -> clicking On again prompts and writes', async () => {
    let persisted: boolean | undefined = false
    env.updateAppOverrides.mockImplementation(async (_id: string, patch: Record<string, unknown>) => {
      persisted = patch.observabilityEnabled as boolean | undefined
      return true
    })
    env.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const props = { appId: 'dh-2', override: false as boolean | undefined, globalConfig: globalConfig(complete) }
    renderOverride(props)
    btn(env.runner.render(props), 'On').props.onClick()
    await settle()
    expect(env.confirm).toHaveBeenCalledTimes(1)
    expect(persisted).toBe(false) // cancelled -> nothing saved
    btn(env.runner.render(props), 'On').props.onClick() // second click must not be swallowed
    await settle()
    expect(env.confirm).toHaveBeenCalledTimes(2)
    expect(persisted).toBe(true)
  })

  it('failed app read releases pending choice -> clicking same option again retries after read recovers', async () => {
    let persisted: boolean | undefined = false
    let reads = 0
    env.updateAppOverrides.mockImplementation(async (_id: string, patch: Record<string, unknown>) => {
      persisted = patch.observabilityEnabled as boolean | undefined
      return true
    })
    env.appGet = async () => {
      reads++
      return reads === 1 ? { success: false } : { success: true, data: { userOverrides: { observabilityEnabled: false } } }
    }
    const props = { appId: 'dh-3', override: false as boolean | undefined, globalConfig: globalConfig({ ...complete, enabled: true }) }
    renderOverride(props)
    btn(env.runner.render(props), 'Follow global').props.onClick() // inherit vs current false -> tries
    await settle()
    expect(reads).toBe(1)
    expect(env.updateAppOverrides).not.toHaveBeenCalled() // unverified read blocked write
    btn(env.runner.render(props), 'Follow global').props.onClick() // retry same option
    await settle()
    expect(reads).toBe(2)
    expect(persisted).toBeUndefined() // now wrote inherit (undefined)
    expect(env.updateAppOverrides).toHaveBeenCalledTimes(1)
  })

  it('parent refresh echo from earlier On write does NOT invalidate a later Follow global still reading settings', async () => {
    let persisted: boolean | undefined = false
    let releaseOnWrite!: (v: boolean) => void
    let onWriteStarted = false
    const calls: Array<boolean | undefined> = []
    env.updateAppOverrides.mockImplementation((_id: string, patch: Record<string, unknown>) => {
      const v = patch.observabilityEnabled as boolean | undefined
      calls.push(v)
      if (v === true && !onWriteStarted) {
        onWriteStarted = true
        return new Promise<boolean>(r => {
          releaseOnWrite = (ok: boolean) => { persisted = true; r(ok) }
        })
      }
      persisted = v
      return Promise.resolve(true)
    })
    env.confirm.mockResolvedValue(true)
    let releaseGlobalRead!: () => void
    let getConfigCalls = 0
    env.getConfig = async () => {
      // Only delay the FOLLOW GLOBAL read (second call):
      if (getConfigCalls === 0) { getConfigCalls = 1; return { success: true, data: globalConfig({ ...complete, enabled: false }) } }
      await new Promise<void>(r => { releaseGlobalRead = r })
      return { success: true, data: globalConfig({ ...complete, enabled: true }) }
    }
    const props = { appId: 'dh-4', override: false as boolean | undefined, globalConfig: globalConfig({ ...complete, enabled: false }) }
    renderOverride(props)
    btn(env.runner.render(props), 'On').props.onClick() // seq 1: On (global Off -> prompts -> confirmed -> write On held)
    await new Promise(r => setTimeout(r, 10))
    expect(onWriteStarted).toBe(true)

    btn(env.runner.render(props), 'Follow global').props.onClick() // seq 2: Follow global starts slow global read
    await new Promise(r => setTimeout(r, 5))

    releaseOnWrite(true) // On write finishes -> parent refresh updates override prop to true
    await settle()
    const refreshedProps = { ...props, override: true as boolean | undefined }
    renderOverride(refreshedProps) // parent's refresh delivers new `override: true` while Follow global is reading!

    releaseGlobalRead() // now slow global read resolves (global On)
    await new Promise(r => setTimeout(r, 20))
    expect(calls).toEqual([true, undefined]) // Follow global write STILL executed after On!
    expect(persisted).toBeUndefined() // final persisted choice is Follow global (undefined), not invalidated by On refresh
  })
})

describe('round-21 last successful write display and per-digital-human isolation', () => {
  it('start Off -> confirm On -> click Off before On returns: On succeeds (refresh stale), Off fails -> panel shows saved On + error', async () => {
    let persisted: boolean | undefined = false
    let releaseOnWrite!: (v: boolean) => void
    let onStarted = false
    env.updateAppOverrides.mockImplementation((_id: string, patch: Record<string, unknown>) => {
      const v = patch.observabilityEnabled as boolean | undefined
      if (v === true && !onStarted) {
        onStarted = true
        return new Promise<boolean>(r => {
          releaseOnWrite = (ok: boolean) => { persisted = true; r(ok) } // On persisted on server
        })
      }
      return Promise.resolve(false) // subsequent Off write FAILS
    })
    env.confirm.mockResolvedValue(true)
    env.getConfig = async () => ({ success: true, data: globalConfig({ ...complete, enabled: true }) })
    const props = { appId: 'dh-1', override: false as boolean | undefined, globalConfig: globalConfig(complete) }
    renderOverride(props)
    btn(env.runner.render(props), 'On').props.onClick() // confirm On -> write On starts (held)
    await new Promise(r => setTimeout(r, 10))
    expect(onStarted).toBe(true)
    btn(env.runner.render(props), 'Off').props.onClick() // click Off before On returns
    await settle()
    releaseOnWrite(true) // On lands on server (its refresh fails/stays stale — override prop stays false)
    await settle() // then Off write runs and fails
    await new Promise(r => setTimeout(r, 10))

    expect(persisted).toBe(true) // server saved On
    expect(btn(env.runner.render(props), 'On').props['aria-pressed']).toBe(true) // display shows last successful write (On)
    expect(btn(env.runner.render(props), 'Off').props['aria-pressed']).toBe(false) // does NOT falsely claim Off saved
    expect(alertsIn(env.runner.render(props)).length).toBeGreaterThan(0) // save error surfaced and NOT wiped
  })

  it('per-app key remount isolates digital human B from in-flight digital human A completion (and AppConfigPanel wires key={appId})', async () => {
    const { readFileSync } = await import('node:fs')
    const src = readFileSync('src/renderer/components/apps/AppConfigPanel.tsx', 'utf8')
    expect(src).toContain('<AppObservabilityOverride key={appId}')

    // Simulate React keyed reconciliation: different `key` -> separate component instance (fresh ComponentRunner hook state).
    const instances = new Map<string, ComponentRunner>()
    const renderKeyed = (key: string, appId: string, override: boolean | undefined) => {
      let r = instances.get(key)
      if (!r) { r = new ComponentRunner(); instances.set(key, r) }
      env.currentOverride = override
      env.lastGlobal = globalConfig({ ...complete, enabled: true })
      const tree = r.render({ appId, override, globalConfig: globalConfig({ ...complete, enabled: true }) })
      return tree
    }
    let gateResolve!: (v: boolean) => void
    const appWrites: string[] = []
    env.updateAppOverrides.mockImplementation(async (appId: string, patch: Record<string, unknown>) => {
      appWrites.push(`${appId}:${String(patch.observabilityEnabled)}`)
      if (appId === 'A') await new Promise<void>(r => { gateResolve = r as (v?: unknown) => void })
      return true
    })
    env.confirm.mockResolvedValue(true)
    env.getConfig = async () => ({ success: true, data: globalConfig({ ...complete, enabled: true }) })
    renderKeyed('A', 'A', false) // both Off initially
    btn(renderKeyed('A', 'A', false), 'On').props.onClick() // start enabling A
    await new Promise(r => setTimeout(r, 10))
    // Switch to B before A's write completes:
    expect(btn(renderKeyed('B', 'B', false), 'Off').props['aria-pressed']).toBe(true) // B shows Off
    gateResolve(true) // A's write finishes late
    await settle()
    expect(btn(renderKeyed('B', 'B', false), 'Off').props['aria-pressed']).toBe(true) // B STILL Off (not flipped by A)
    expect(appWrites.some(w => w.startsWith('B:'))).toBe(false) // nothing written to B
  })
})

describe('round-22 Off after failed read + effective global at Follow global save time', () => {
  it('start Off -> confirm On -> choose Follow global (read fails) -> On succeeds with stale refresh -> click Off issues write', async () => {
    let persisted: boolean | undefined = false
    let releaseOnWrite!: (v: boolean) => void
    let onStarted = false
    const writes: Array<boolean | undefined> = []
    env.updateAppOverrides.mockImplementation((_id: string, patch: Record<string, unknown>) => {
      const v = patch.observabilityEnabled as boolean | undefined
      writes.push(v)
      if (v === true && !onStarted) {
        onStarted = true
        return new Promise<boolean>(r => { releaseOnWrite = (ok: boolean) => { persisted = true; r(ok) } })
      }
      persisted = v
      return Promise.resolve(true)
    })
    env.confirm.mockResolvedValue(true)
    let globalReadCalls = 0
    env.getConfig = async () => {
      globalReadCalls++
      if (globalReadCalls === 2) return { success: false, code: 'CONFIG_UNREADABLE' } // Follow global pre-save read fails!
      return { success: true, data: globalConfig({ ...complete, enabled: true }) }
    }
    const props = { appId: 'dh-7', override: false as boolean | undefined, globalConfig: globalConfig(complete) }
    renderOverride(props)
    btn(env.runner.render(props), 'On').props.onClick() // start On (confirm On) -> write held
    await new Promise(r => setTimeout(r, 10))
    expect(onStarted).toBe(true)
    btn(env.runner.render(props), 'Follow global').props.onClick() // choose Follow global while On saving
    await new Promise(r => setTimeout(r, 10))
    expect(globalReadCalls).toBeGreaterThanOrEqual(2) // read attempted and failed
    releaseOnWrite(true) // now On succeeds; refresh fails/stale so parent override prop stays false
    await settle()
    expect(btn(env.runner.render(props), 'On').props['aria-pressed']).toBe(true) // panel shows saved On

    btn(env.runner.render(props), 'Off').props.onClick() // clicking Off must ISSUE A WRITE
    await settle()
    expect(writes[writes.length - 1]).toBe(false) // Off write actually issued!
    expect(persisted).toBe(false)
  })

  it('Follow global refresh at save time reflects another client enabling global between read and commit', async () => {
    env.confirm.mockResolvedValue(true)
    let getConfigCalls = 0
    env.getConfig = async () => {
      getConfigCalls++
      // pre-save read says global Off; post-save refresh says another client enabled global On:
      return { success: true, data: globalConfig({ ...complete, enabled: getConfigCalls >= 2 }) }
    }
    env.appGet = async () => ({ success: true, data: { userOverrides: { observabilityEnabled: false } } })
    env.updateAppOverrides.mockImplementation(async () => true)
    const props = { appId: 'dh-8', override: false as boolean | undefined, globalConfig: globalConfig({ ...complete, enabled: false }) }
    renderOverride(props)
    btn(env.runner.render(props), 'Follow global').props.onClick()
    await settle()
    await new Promise(r => setTimeout(r, 10))
    expect(env.updateAppOverrides).toHaveBeenCalledWith('dh-8', { observabilityEnabled: undefined }) // inherited
    const text = nodes(env.runner.render(props)).map(textOf).join(' ')
    expect(text).toContain('turns are sent to the observability service') // effective On at save time — NOT "not exported"
    expect(text).not.toContain('Turns are not exported for this digital human.')
  })
})

describe('round-23 saved choice independent of post-save global refresh', () => {
  it('global On: save Follow global, HOLD post-save read, then save Off -> older read returns: stays Off and Follow global can be clicked again', async () => {
    let persisted: boolean | undefined = true // initial explicit On
    env.updateAppOverrides.mockImplementation(async (_id: string, patch: Record<string, unknown>) => {
      persisted = patch.observabilityEnabled as boolean | undefined
      return true
    })
    let getConfigCalls = 0
    let releasePostSaveRead!: () => void
    const postSaveHeld = new Promise<void>(r => { releasePostSaveRead = r })
    env.getConfig = async () => {
      getConfigCalls++
      if (getConfigCalls === 2) { await postSaveHeld } // post-save read of Follow global HELD
      return { success: true, data: globalConfig({ ...complete, enabled: true }) }
    }
    env.appGet = async () => ({ success: true, data: { userOverrides: { observabilityEnabled: true } } })
    env.confirm.mockResolvedValue(true)
    const props = { appId: 'dh-99', override: true as boolean | undefined, globalConfig: globalConfig({ ...complete, enabled: true }) }
    renderOverride(props)
    btn(env.runner.render(props), 'Follow global').props.onClick() // write inherit -> commits undefined BEFORE post-save read await
    await new Promise(r => setTimeout(r, 15))
    expect(getConfigCalls).toBe(2) // reached held post-save read

    btn(env.runner.render(props), 'Off').props.onClick() // user clicks Off while older read held
    await settle()
    expect(persisted).toBe(false) // Off persisted on server
    expect(btn(env.runner.render(props), 'Off').props['aria-pressed']).toBe(true)

    releasePostSaveRead() // OLDER post-save read now returns (verified global On)
    await new Promise(r => setTimeout(r, 15))
    expect(persisted).toBe(false) // still Off persisted
    const treeAfter = env.runner.render(props)
    expect(btn(treeAfter, 'Off').props['aria-pressed']).toBe(true) // selection did NOT flip back to Follow global
    expect(btn(treeAfter, 'Follow global').props['aria-pressed']).toBe(false)
    expect(nodes(treeAfter).map(textOf).join(' ')).not.toContain('turns are sent to the observability service') // does NOT say turns are sent for Off

    // Clicking Follow global again produces a NEW write:
    btn(env.runner.render(props), 'Follow global').props.onClick()
    await settle()
    await new Promise(r => setTimeout(r, 15))
    expect(persisted).toBeUndefined() // inherit persisted by the new click
    expect(env.updateAppOverrides.mock.calls.at(-1)![1]).toEqual({ observabilityEnabled: undefined })
  })

  it('unverified post-save read keeps saved Follow global choice without claiming definite "not exported" state', async () => {
    env.updateAppOverrides.mockImplementation(async () => true)
    let getConfigCalls = 0
    env.getConfig = async () => {
      getConfigCalls++
      // pre-save read verified global Off; post-save refresh fails -> must NOT claim definite Off status
      return getConfigCalls === 1 ? { success: true, data: globalConfig({ ...complete, enabled: false }) } : { success: false, code: 'CONFIG_UNREADABLE' }
    }
    env.appGet = async () => ({ success: true, data: { userOverrides: { observabilityEnabled: false } } })
    const props = { appId: 'dh-100', override: false as boolean | undefined, globalConfig: globalConfig({ ...complete, enabled: false }) }
    renderOverride(props)
    btn(env.runner.render(props), 'Follow global').props.onClick()
    await settle()
    await new Promise(r => setTimeout(r, 15))
    const tree = env.runner.render(props)
    expect(btn(tree, 'Follow global').props['aria-pressed']).toBe(true) // saved choice is Follow global
    const text = nodes(tree).map(textOf).join(' ')
    expect(text).not.toContain('Turns are not exported for this digital human.') // no definite Off claim on unverified read
    expect(text).not.toContain('turns are sent to the observability service') // nor definite On claim
    expect(text).toContain('Could not verify current global settings') // honest unverified status
  })
})
