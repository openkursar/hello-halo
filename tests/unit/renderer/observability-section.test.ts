/**
 * ObservabilitySection — settings/consent round trips at the component-logic
 * level, following the repo's hook-runner pattern (no DOM): destination
 * changes stay drafts until Save, cancel saves nothing, a failed save keeps
 * drafts, enabling always asks consent, transport validation gates enabling,
 * and the generic OTLP target needs no secret.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const env = vi.hoisted(() => ({
  runner: null as any,
  setConfig: vi.fn(),
  confirm: vi.fn(),
  getConfig: vi.fn(),
  effects: [] as Array<{ effect: () => void | (() => void); deps?: any[] }>,
  lastDeps: undefined as any[] | undefined,
}))

vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (value: any) => env.runner.state(value),
  useRef: (init: any) => env.runner.ref(init),
  useCallback: (fn: any) => fn,
  useEffect: (effect: () => void | (() => void), deps?: any[]) => { env.effects.push({ effect, deps }) },
}))
vi.mock('../../../src/renderer/i18n', () => ({
  useTranslation: () => ({ t: (text: string) => text }),
}))
vi.mock('../../../src/renderer/api', () => ({
  api: { setConfig: env.setConfig, getConfig: env.getConfig },
}))
vi.mock('../../../src/renderer/hooks/useConfirmDialog', () => ({
  useConfirmDialog: () => ({ showConfirm: env.confirm, DialogComponent: null }),
}))

import { ObservabilitySection } from '../../../src/renderer/components/settings/ObservabilitySection'

class ComponentRunner {
  values: any[] = []
  index = 0
  effectDeps: Array<any[] | undefined> = []
  state(initial: any) {
    const index = this.index++
    if (!(index in this.values)) this.values[index] = typeof initial === 'function' ? initial() : initial
    return [this.values[index], (update: any) => { this.values[index] = typeof update === 'function' ? update(this.values[index]) : update }]
  }
  ref(initial: any) {
    const i = this.index++
    if (!(i in this.values)) this.values[i] = { current: initial }
    return this.values[i]
  }
  render(component: () => any) { this.index = 0; env.runner = this; env.effects.length = 0; const tree = component(); this.runEffects(); return tree }
  runEffects() {
    // Per-effect dep tracking, like React (each hook index keeps its own deps).
    env.effects.forEach(({ effect, deps }, i) => {
      const last = this.effectDeps[i]
      const changed = !deps || !last || deps.length !== last.length || deps.some((d, k) => d !== last[k])
      if (changed) effect()
      this.effectDeps[i] = deps
    })
    env.effects.length = 0
  }
}

function nodes(tree: any): any[] {
  if (!tree || typeof tree !== 'object') return []
  // Keep the component element itself (so its props, like a Switch's
  // onCheckedChange, stay reachable) alongside its rendered children.
  if (typeof tree.type === 'function') return [tree, ...nodes(tree.type(tree.props))]
  return [tree, ...[tree.props?.children].flat(Infinity).flatMap(nodes)]
}
const textOf = (node: any): string =>
  node && typeof node === 'object'
    ? [node?.props?.children].flat(Infinity).map(child => typeof child === 'string' ? child : child && typeof child === 'object' ? textOf(child) : '').join('')
    : ''
const buttonWith = (tree: any, text: string) => nodes(tree).filter(n => n.type === 'button' && textOf(n) === text)
const selectIn = (tree: any) => nodes(tree).find(n => n.type === 'select')
const openPanel = (tree: any, render: () => any) => {
  const accordion = nodes(tree).find(n => n.props?.['aria-controls'] === 'observability-panel')
  accordion.props.onClick()
  return render()
}
const switchIn = (tree: any) => nodes(tree).find(n => n.props && typeof n.props.onCheckedChange === 'function')
const alertsIn = (tree: any) => nodes(tree).filter(n => n.props?.role === 'alert').map(textOf)
const settle = () => new Promise(r => setTimeout(r, 0))

function configWith(langfuse: Record<string, unknown>) {
  return { observability: { langfuse } } as any
}
const baseConfig = { enabled: false, baseUrl: 'https://lf.example', publicKey: 'pk', secretKey: 'sk' }

beforeEach(() => {
  env.effects.length = 0
  env.lastDeps = undefined
  env.setConfig.mockReset().mockResolvedValue({ success: true, data: configWith(baseConfig) })
  env.getConfig.mockReset()
  env.confirm.mockReset().mockResolvedValue(true)
})

describe('settings round trips', () => {
  it('destination edits are drafts until Save commits them', async () => {
    const runner = new ComponentRunner()
    let saved: any = null
    env.setConfig.mockImplementation(async (_patch: any) => { return { success: true, data: null } })
    let tree = runner.render(() => ObservabilitySection({ config: configWith(baseConfig), setConfig: (c: any) => { saved = c } }) as any)
    const render = () => runner.render(() => ObservabilitySection({ config: configWith(baseConfig), setConfig: (c: any) => { saved = c } }) as any)
    tree = openPanel(tree, render)
    const select = selectIn(tree)
    expect(select.props.value).toBe('langfuse')
    // Changing the target must NOT save yet.
    select.props.onChange({ target: { value: 'otlp' } })
    tree = render()
    expect(env.setConfig).not.toHaveBeenCalled()
    // Save commits the drafted destination.
    buttonWith(tree, 'Save')[0].props.onClick()
    await settle()
    expect(env.setConfig).toHaveBeenCalledTimes(1)
    expect(env.setConfig.mock.calls[0][0].observability.langfuse.format).toBe('otlp')
  })

  it('cancel (no Save) persists nothing', () => {
    const runner = new ComponentRunner()
    let tree = runner.render(() => ObservabilitySection({ config: configWith(baseConfig), setConfig: vi.fn() }) as any)
    tree = openPanel(tree, () => runner.render(() => ObservabilitySection({ config: configWith(baseConfig), setConfig: vi.fn() }) as any))
    selectIn(tree).props.onChange({ target: { value: 'langsmith' } })
    expect(env.setConfig).not.toHaveBeenCalled()
  })

  it('a failed save keeps the drafts for retry', async () => {
    const runner = new ComponentRunner()
    env.setConfig.mockRejectedValue(new Error('disk full'))
    const render = () => runner.render(() => ObservabilitySection({ config: configWith(baseConfig), setConfig: vi.fn() }) as any)
    let tree = openPanel(render(), render)
    selectIn(tree).props.onChange({ target: { value: 'otlp' } })
    tree = render()
    buttonWith(tree, 'Save')[0].props.onClick()
    await settle()
    expect(env.setConfig).toHaveBeenCalledTimes(1)
    tree = render()
    expect(alertsIn(tree).join(' ')).toContain('Could not save')
    // Draft survives: the select still shows the unsaved destination.
    expect(selectIn(tree).props.value).toBe('otlp')
  })

  it('enabling asks consent, and a declined dialog saves nothing', async () => {
    const runner = new ComponentRunner()
    env.confirm.mockResolvedValue(false)
    const render = () => runner.render(() => ObservabilitySection({ config: configWith(baseConfig), setConfig: vi.fn() }) as any)
    let tree = openPanel(render(), render)
    switchIn(tree).props.onCheckedChange(true)
    await settle()
    expect(env.confirm).toHaveBeenCalledTimes(1) // consent fires at the enable point
    expect(env.setConfig).not.toHaveBeenCalled() // declined → nothing saved
    env.confirm.mockResolvedValue(true)
    tree = render()
    switchIn(tree).props.onCheckedChange(true)
    await settle()
    expect(env.setConfig).toHaveBeenCalledTimes(1)
    expect(env.setConfig.mock.calls[0][0].observability.langfuse.enabled).toBe(true)
  })

  it('transport validation blocks enabling without required fields', async () => {
    const runner = new ComponentRunner()
    const noUrl = { ...baseConfig, baseUrl: '' }
    const render = () => runner.render(() => ObservabilitySection({ config: configWith(noUrl), setConfig: vi.fn() }) as any)
    const tree = openPanel(render(), render)
    switchIn(tree).props.onCheckedChange(true)
    await settle()
    expect(env.confirm).not.toHaveBeenCalled()
    expect(env.setConfig).not.toHaveBeenCalled()
    expect(alertsIn(render()).join(' ')).toContain('before enabling observability')
  })

  it('the generic OTLP target does not require a secret', async () => {
    const runner = new ComponentRunner()
    const noSecret = { enabled: false, baseUrl: 'https://collector.example', publicKey: '', secretKey: '' }
    const render = () => runner.render(() => ObservabilitySection({ config: configWith(noSecret), setConfig: vi.fn() }) as any)
    let tree = openPanel(render(), render)
    selectIn(tree).props.onChange({ target: { value: 'otlp' } })
    tree = render()
    switchIn(tree).props.onCheckedChange(true)
    await settle()
    expect(env.confirm).toHaveBeenCalledTimes(1) // validation passed → consent asked
    expect(env.setConfig.mock.calls[0]?.[0].observability.langfuse.format).toBe('otlp')
  })
})

describe('switch-off is a switch-only change', () => {
  it('turning off with dirty drafts sends only { enabled: false } and never commits drafts', async () => {
    const runner = new ComponentRunner()
    const cfg = configWith({ ...baseConfig, enabled: true })
    const render = () => runner.render(() => ObservabilitySection({ config: cfg, setConfig: vi.fn() }) as any)
    let tree = openPanel(render(), render)
    // Dirty draft: change target to otlp and clear baseUrl (incomplete).
    selectIn(tree).props.onChange({ target: { value: 'otlp' } })
    tree = render()
    const baseInput = nodes(tree).find(n => n.type === 'input' && n.props.value !== undefined && n.props.type === 'text' && n.props.placeholder?.startsWith('e.g.'))
    baseInput.props.onChange({ target: { value: '' } })
    tree = render()

    switchIn(tree).props.onCheckedChange(false)
    await settle()
    expect(env.setConfig).toHaveBeenCalledTimes(1)
    const patch = env.setConfig.mock.calls[0][0]
    expect(patch).toEqual({ observability: { langfuse: { enabled: false } } }) // switch only, no draft fields
  })
})

describe('credential removal and stale form protection', () => {
  it('explicit Clear + Save is not blocked — sends secretKey only (switch untouched), shows paused hint AFTER success', async () => {
    const runner = new ComponentRunner()
    const cfg = configWith({ ...baseConfig, enabled: true })
    const render = () => runner.render(() => ObservabilitySection({ config: cfg, setConfig: vi.fn() }) as any)
    let tree = openPanel(render(), render)
    const clearBtn = nodes(tree).find(n => n.type === 'button' && textOf(n) === 'Clear')
    clearBtn.props.onClick()
    tree = render()
    buttonWith(tree, 'Save')[0].props.onClick()
    await settle()
    expect(env.setConfig).toHaveBeenCalledTimes(1)
    const body = env.setConfig.mock.calls[0][0].observability.langfuse
    expect(body.secretKey).toBe('')
    expect('enabled' in body).toBe(false) // ordinary Save preserves latest switch state
    expect(alertsIn(render()).join(' ')).toContain('Secret Key removed')
  })

  it('empty Save is a no-op; Save touching only another field still omits secretKey (stale secret never overwrites server secret)', async () => {
    const runner = new ComponentRunner()
    const cfg = configWith({ ...baseConfig, enabled: true })
    const render = () => runner.render(() => ObservabilitySection({ config: cfg, setConfig: vi.fn() }) as any)
    let tree = openPanel(render(), render)
    buttonWith(tree, 'Save')[0].props.onClick()
    await settle()
    expect(env.setConfig).not.toHaveBeenCalled() // empty Save sends nothing
    // Touch publicKey only and save -> secretKey still omitted:
    const pkInput = nodes(tree).find(n => n.type === 'input' && n.props.placeholder?.startsWith('pk-lf'))
    pkInput.props.onChange({ target: { value: 'pk-new' } })
    tree = render()
    buttonWith(tree, 'Save')[0].props.onClick()
    await settle()
    expect(env.setConfig).toHaveBeenCalledTimes(1)
    const body = env.setConfig.mock.calls[0][0].observability.langfuse
    expect(body.publicKey).toBe('pk-new')
    expect('secretKey' in body).toBe(false) // server shallow-merge keeps current stored secret
  })
})

describe('round-12 activation/save separation', () => {
  it('two open forms: stale form Save does NOT resurrect switch state changed by the other form (server merge)', async () => {
    const runnerA = new ComponentRunner()
    const runnerB = new ComponentRunner()
    // Both forms open with enabled: false. Form A enables (server becomes enabled: true).
    const server = { ...baseConfig, enabled: false }
    env.setConfig.mockImplementation(async (patch: any) => {
      const merged = { ...server, ...(patch.observability?.langfuse ?? {}) }
      Object.assign(server, merged)
      return { success: true, data: configWith({ ...server }) }
    })
    const cfg = configWith({ ...server })
    let treeA = openPanel(runnerA.render(() => ObservabilitySection({ config: cfg, setConfig: vi.fn() }) as any),
      () => runnerA.render(() => ObservabilitySection({ config: cfg, setConfig: vi.fn() }) as any))
    let treeB = openPanel(runnerB.render(() => ObservabilitySection({ config: cfg, setConfig: vi.fn() }) as any),
      () => runnerB.render(() => ObservabilitySection({ config: cfg, setConfig: vi.fn() }) as any))

    // Form A toggles On.
    switchIn(treeA).props.onCheckedChange(true)
    await settle()
    expect(server.enabled).toBe(true)

    // Stale form B (still thinks enabled=false) edits publicKey and Saves.
    const pkInput = nodes(treeB).find(n => n.type === 'input' && n.props.placeholder?.startsWith('pk-lf'))
    pkInput.props.onChange({ target: { value: 'pk-edited' } })
    treeB = runnerB.render(() => ObservabilitySection({ config: cfg, setConfig: vi.fn() }) as any)
    buttonWith(treeB, 'Save')[0].props.onClick()
    await settle()
    expect(server.enabled).toBe(true) // latest switch state preserved!
    expect(server.publicKey).toBe('pk-edited') // form B's edit saved
  })

  it('clearing a required field then enabling is refused even after Clear', async () => {
    const runner = new ComponentRunner()
    const render = () => runner.render(() => ObservabilitySection({ config: configWith(baseConfig), setConfig: vi.fn() }) as any)
    let tree = openPanel(render(), render)
    // Click Clear on secret, then immediately toggle On (switch currently off).
    nodes(tree).find(n => n.type === 'button' && textOf(n) === 'Clear').props.onClick()
    tree = render()
    switchIn(tree).props.onCheckedChange(true)
    await settle()
    expect(env.confirm).not.toHaveBeenCalled() // validation refused before consent
    expect(env.setConfig).not.toHaveBeenCalled() // nothing saved
  })

  it('rejected save never shows removal/paused feedback (only shows save-failed alert)', async () => {
    const runner = new ComponentRunner()
    env.setConfig.mockResolvedValue({ success: false, error: 'write refused' })
    const cfg = configWith({ ...baseConfig, enabled: true })
    const render = () => runner.render(() => ObservabilitySection({ config: cfg, setConfig: vi.fn() }) as any)
    let tree = openPanel(render(), render)
    nodes(tree).find(n => n.type === 'button' && textOf(n) === 'Clear').props.onClick()
    tree = render()
    buttonWith(tree, 'Save')[0].props.onClick()
    await settle()
    tree = render()
    const alerts = alertsIn(tree).join(' ')
    expect(alerts).toContain('Could not save')
    expect(alerts).not.toContain('Secret Key removed')
  })
})

describe('destination conflict handling keeps draft and requests refresh', () => {
  it('on CONFIG_DESTINATION_CONFLICT: draft and touched kept, refresh requested, conflict hint shown', async () => {
    const runner = new ComponentRunner()
    const initial = configWith(baseConfig)
    let currentCfg: any = initial
    const conflictResult = { success: false, code: 'CONFIG_DESTINATION_CONFLICT', error: 'conflict' }
    env.setConfig.mockResolvedValue(conflictResult)
    const freshServer = configWith({ ...baseConfig, baseUrl: 'https://lf-other.example', secretKey: 'sk-elsewhere' })
    env.getConfig.mockResolvedValue({ success: true, data: freshServer })

    const render = () => runner.render(() => ObservabilitySection({
      config: currentCfg,
      setConfig: (c: any) => { currentCfg = c },
    }) as any)
    let tree = openPanel(render(), render)
    const baseInput = nodes(tree).find(n => n.type === 'input' && n.props.placeholder?.startsWith('e.g.'))
    baseInput.props.onChange({ target: { value: 'https://lf-mydraft.example' } })
    tree = render()
    buttonWith(tree, 'Save')[0].props.onClick()
    await settle()
    tree = render()
    await settle()
    tree = render()

    expect(env.getConfig).toHaveBeenCalledTimes(1) // refresh requested
    expect(currentCfg).toBe(freshServer) // config prop refreshed with latest server state
    // Draft preserved despite refresh changing stored prop: find baseUrl input value.
    const afterInput = nodes(tree).find(n => n.type === 'input' && n.props.placeholder?.startsWith('e.g.'))
    expect(afterInput.props.value).toBe('https://lf-mydraft.example') // draft kept!
    expect(alertsIn(tree).join(' ')).toContain('your draft is kept')
    expect(alertsIn(tree).join(' ')).not.toContain('Could not save') // not generic error
  })
})



describe('round-18 saved-target feedback and pending-save draft preservation', () => {
  const lfCfg = { enabled: true, format: 'langfuse', baseUrl: 'https://lf.example', publicKey: 'pk-saved-1', secretKey: 'sk-saved-1' }

  it('Clear configured key + switch to generic OTLP + Save while enabled: saved target needs no key -> no paused hint, key cleared', async () => {
    const runner = new ComponentRunner()
    let storedLf: any = { ...lfCfg }
    let setCfgArg: any = null
    env.setConfig.mockImplementation(async (patch: any) => {
      storedLf = { ...storedLf, ...patch.observability.langfuse }
      return { success: true, data: configWith(storedLf) }
    })
    const mount = () => {
      const c = configWith(storedLf)
      return ObservabilitySection({ config: c, setConfig: () => {} } as any)
    }
    let tree = openPanel(runner.render(mount), () => runner.render(mount))
    // Click Clear button next to Secret Key (clearSecret = true):
    const clearBtn = nodes(tree).find(n => n.type === 'button' && /Clear/.test(textOf(n)))
    expect(clearBtn).toBeTruthy()
    clearBtn.props.onClick()
    // Switch target to generic otlp:
    const sel = selectIn(runner.render(mount))
    sel.props.onChange({ target: { value: 'otlp' } })
    tree = runner.render(mount)
    const saveBtn = buttonWith(tree, 'Save')[0]
    await saveBtn.props.onClick()
    tree = runner.render(mount)
    expect(storedLf.format).toBe('otlp')
    expect(storedLf.secretKey).toBe('')
    expect(storedLf.enabled).toBe(true) // switch stayed on
    const allText = nodes(tree).map(textOf).join(' | ')
    expect(allText).not.toContain('export is paused')
    expect(allText).not.toContain('Reporting is paused')
  })

  it('edits typed into baseUrl while Save is pending survive save completion (only submitted version resets)', async () => {
    const runner = new ComponentRunner()
    let resolveSave!: (r: any) => void
    env.setConfig.mockImplementation(() => new Promise(r => { resolveSave = r }))
    let storedLf: any = { ...lfCfg, enabled: false }
    const mount = () => {
      const c = configWith(storedLf)
      return ObservabilitySection({ config: c, setConfig: () => {} } as any)
    }
    let tree = openPanel(runner.render(mount), () => runner.render(mount))
    const baseInput = () => nodes(tree).find(n => n.type === 'input' && n.props.value && String(n.props.value).startsWith('https://'))
    baseInput().props.onChange({ target: { value: 'https://submitted.example' } })
    tree = runner.render(mount)
    const saveBtn = buttonWith(tree, 'Save')[0]
    saveBtn.props.onClick() // starts save, suspends on pending promise
    await settle()
    // While Save is pending, user types another edit into baseUrl:
    tree = runner.render(mount)
    baseInput().props.onChange({ target: { value: 'https://typed-later.example' } })
    storedLf = { ...storedLf, baseUrl: 'https://submitted.example' }
    resolveSave({ success: true, data: configWith(storedLf) })
    await settle()
    tree = runner.render(mount)
    expect(baseInput().props.value).toBe('https://typed-later.example')
  })
})


describe('round-19 keep next edit savable with parent feedback (B saved, C typed, then C saved against B)', () => {
  it('URL B saved while user typed C; parent applies returned config -> field stays C, dirty stays on, next Save sends C against B', async () => {
    const runner = new ComponentRunner()
    let parentConfig: any = configWith({ enabled: false, format: 'langfuse', baseUrl: 'https://a.example', publicKey: 'pk-1', secretKey: 'sk-1' })
    let pendingResolve!: (r: any) => void
    const requests: any[] = []
    env.setConfig.mockImplementation((patch: any) => {
      requests.push(patch)
      if (requests.length === 1) return new Promise(r => { pendingResolve = r })
      // second save merges against current stored (now B) and returns C:
      const merged = { ...parentConfig.observability.langfuse, ...patch.observability.langfuse }
      return Promise.resolve({ success: true, data: configWith(merged) })
    })
    const mount = () => ObservabilitySection({
      config: parentConfig,
      setConfig: (next: any) => { parentConfig = next }, // parent applies returned config
    }) as any
    let tree = openPanel(runner.render(mount), () => runner.render(mount))
    const urlInput = () => nodes(tree).find(n => n.type === 'input' && n.props.type === 'text')
    // type URL B:
    urlInput().props.onChange({ target: { value: 'https://b.example' } })
    tree = runner.render(mount)
    expect(urlInput().props.value).toBe('https://b.example')
    // Save (pending):
    buttonWith(tree, 'Save')[0].props.onClick()
    await settle()
    expect(requests).toHaveLength(1)
    // User types C before reply arrives:
    urlInput().props.onChange({ target: { value: 'https://c.example' } })
    tree = runner.render(mount)
    // Reply arrives: stored is now B; parent applies returned config:
    pendingResolve({ success: true, data: configWith({ enabled: false, format: 'langfuse', baseUrl: 'https://b.example', publicKey: 'pk-1', secretKey: 'sk-1' }) })
    await settle()
    tree = runner.render(mount) // runs config-sync effect with returned B config — must NOT clobber C!
    expect(urlInput().props.value).toBe('https://c.example') // field stayed C, did NOT revert to B

    // Second Save must actually save C against B:
    const saveBtn = buttonWith(tree, 'Save')[0]
    await saveBtn.props.onClick()
    await settle()
    expect(requests).toHaveLength(2) // second request actually sent (was not disabled/dirty=false)
    expect(requests[1].observability.langfuse.baseUrl).toBe('https://c.example') // sends C
    expect(requests[1].observability.expectedDestination).toBe(JSON.stringify(['langfuse', 'https://b.example'])) // against committed baseline B!
    tree = runner.render(mount)
    expect(urlInput().props.value).toBe('https://c.example') // stays C after save
  })
})

describe('round-20 key hint honesty on draft destination change before save', () => {
  it('with reporting off and saved key, editing URL changes placeholder/hint away from "leave empty to keep it"', () => {
    const runner = new ComponentRunner()
    const cfg = configWith({ enabled: false, format: 'langfuse', baseUrl: 'https://lf-a.example', publicKey: 'pk-1', secretKey: 'sk-saved-1' })
    let tree = openPanel(runner.render(() => ObservabilitySection({ config: cfg, setConfig: () => {} } as any)),
                         () => runner.render(() => ObservabilitySection({ config: cfg, setConfig: () => {} } as any)))
    const secretInput = () => nodes(tree).find(n => n.type === 'input' && n.props.type === 'password')
    expect(secretInput().props.placeholder).toContain('leave empty to keep it')
    const urlInput = () => nodes(tree).find(n => n.type === 'input' && String(n.props.value || '').startsWith('https://'))
    urlInput().props.onChange({ target: { value: 'https://lf-b.example' } })
    tree = runner.render(() => ObservabilitySection({ config: cfg, setConfig: () => {} } as any))
    expect(secretInput().props.placeholder).not.toContain('leave empty to keep it')
    const allText = nodes(tree).map(textOf).join(' | ')
    expect(allText).toContain('the stored key will be cleared when you save')
  })
})


describe('round-21 removal notice stays visible when generic OTLP hides key input', () => {
  it('Clear key then switch to no-auth OTLP: password input hidden but removal notice STILL visible; destination-change notice also visible', () => {
    const runner = new ComponentRunner()
    const cfg = configWith({ enabled: false, format: 'langfuse', baseUrl: 'https://lf.example', publicKey: 'pk-1', secretKey: 'sk-saved-1' })
    const mount = () => ObservabilitySection({ config: cfg, setConfig: () => {} } as any)
    let tree = openPanel(runner.render(mount), () => runner.render(mount))
    // Click Clear:
    nodes(tree).find(n => n.type === 'button' && textOf(n) === 'Clear').props.onClick()
    // Switch target to generic otlp (hides secretShown):
    selectIn(runner.render(mount)).props.onChange({ target: { value: 'otlp' } })
    tree = runner.render(mount)
    expect(nodes(tree).some(n => n.type === 'input' && n.props.type === 'password')).toBe(false) // password field hidden
    const joined = nodes(tree).map(textOf).join(' | ')
    expect(joined).toContain('The stored key will be removed when you save.') // removal notice OUTSIDE conditional field!

    // Also destination-change-only removal notice when switching URL/format with saved key:
    const runner2 = new ComponentRunner()
    const cfgOff = configWith({ enabled: false, format: 'langfuse', baseUrl: 'https://lf.example', publicKey: 'pk-1', secretKey: 'sk-saved-1' })
    let tree2 = openPanel(runner2.render(() => ObservabilitySection({ config: cfgOff, setConfig: () => {} } as any)),
                          () => runner2.render(() => ObservabilitySection({ config: cfgOff, setConfig: () => {} } as any)))
    selectIn(tree2).props.onChange({ target: { value: 'otlp' } })
    tree2 = runner2.render(() => ObservabilitySection({ config: cfgOff, setConfig: () => {} } as any))
    expect(nodes(tree2).map(textOf).join(' | ')).toContain('the stored key will be cleared when you save')
  })
})

describe('round-22 LangSmith project ByteString header field validation', () => {
  it('unsendable project name 项目甲 explains limitation at the field; normal Latin-1 project does not', () => {
    const runner = new ComponentRunner()
    const cfg = configWith({ enabled: false, format: 'langsmith', baseUrl: 'https://api.smith.langchain.com', publicKey: 'proj-1', secretKey: 'ls-key' })
    const mount = () => ObservabilitySection({ config: cfg, setConfig: () => {} } as any)
    let tree = openPanel(runner.render(mount), () => runner.render(mount))
    expect(nodes(tree).map(textOf).join(' ')).not.toContain('Project name is sent in an HTTP header')
    const pubInput = () => nodes(tree).find(n => n.type === 'input' && n.props.placeholder === 'Project name (default)')
    pubInput().props.onChange({ target: { value: '项目甲' } })
    tree = runner.render(mount)
    expect(nodes(tree).map(textOf).join(' ')).toContain('Project name is sent in an HTTP header')
    pubInput().props.onChange({ target: { value: 'proyecto-1' } }) // Latin-1 accent is ByteString-compatible
    tree = runner.render(mount)
    expect(nodes(tree).map(textOf).join(' ')).not.toContain('Project name is sent in an HTTP header')
  })
})
