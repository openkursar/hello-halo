/**
 * Pi connection refresh-failure recovery in AdvancedSection + LocalEnginePanel,
 * plus preservation of Claude Code / Codex runtime reload behavior.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ENGINE_IDS, type EngineId, type LocalEngineInstallation } from '../../../src/shared/types/engine'
import { DEFAULT_MAX_TURNS } from '../../../src/shared/constants/agent-limits'
import type { EngineAvailabilityReport, HaloConfig } from '../../../src/renderer/types'

interface Runner {
  state: (initial: unknown) => [unknown, (update: unknown) => void]
  ref: (initial: unknown) => { current: unknown }
  effect: (fn: () => void | (() => void), deps?: unknown[]) => void
  id: () => string
}

const env = vi.hoisted(() => ({
  runner: null as Runner | null,
  getEngineAvailability: vi.fn(),
  getConfig: vi.fn(),
  setConfig: vi.fn(),
  scanLocalEngine: vi.fn(),
  connectLocalEngine: vi.fn(),
  recordExternalRuntimeIntent: vi.fn(),
  reloadEngineStore: vi.fn(),
  runtimeOnUse: {} as Record<string, (() => Promise<boolean>) | undefined>,
}))

vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (value: unknown) => env.runner!.state(value),
  useRef: (value: unknown) => env.runner!.ref(value),
  useEffect: (fn: () => void | (() => void), deps?: unknown[]) => env.runner!.effect(fn, deps),
  useId: () => env.runner!.id(),
}))

vi.mock('../../../src/renderer/i18n', () => ({
  useTranslation: () => ({ t: (text: string) => text }),
}))

vi.mock('../../../src/renderer/api', () => ({
  api: {
    getEngineAvailability: env.getEngineAvailability,
    getConfig: env.getConfig,
    setConfig: env.setConfig,
    scanLocalEngine: env.scanLocalEngine,
    connectLocalEngine: env.connectLocalEngine,
    recordExternalRuntimeIntent: env.recordExternalRuntimeIntent,
  },
}))

vi.mock('../../../src/renderer/stores/app.store', () => {
  const state = () => ({ settingsFocus: null })
  const useAppStore = (selector: (value: unknown) => unknown) => selector(state())
  useAppStore.getState = state
  return { useAppStore }
})

vi.mock('../../../src/renderer/stores/engine.store', () => ({
  useEngineStore: { getState: () => ({ reload: env.reloadEngineStore }) },
}))

vi.mock('../../../src/renderer/components/settings/CLIConfigSection', () => ({
  CLIConfigSection: () => null,
}))

vi.mock('../../../src/renderer/components/ui/NumberInput', () => ({
  NumberInput: () => null,
}))

vi.mock('../../../src/renderer/components/ui/Switch', () => ({
  Switch: () => null,
  switchRowHover: '',
}))

vi.mock('../../../src/renderer/components/settings/external-runtime/RuntimeSection', () => ({
  RuntimeSection: (props: { runtimeId: string; onUse: () => Promise<boolean> }) => {
    env.runtimeOnUse[props.runtimeId] = props.onUse
    return null
  },
}))

import { AdvancedSection } from '../../../src/renderer/components/settings/AdvancedSection'
import { LocalEnginePanel } from '../../../src/renderer/components/settings/LocalEnginePanel'

class ComponentRunner implements Runner {
  values: unknown[] = []
  index = 0
  pendingEffects: Array<() => void | (() => void)> = []
  ranEffects = new Set<number>()

  state(initial: unknown): [unknown, (update: unknown) => void] {
    const idx = this.index++
    if (!(idx in this.values)) {
      this.values[idx] = typeof initial === 'function' ? (initial as () => unknown)() : initial
    }
    return [
      this.values[idx],
      (update: unknown) => {
        this.values[idx] = typeof update === 'function'
          ? (update as (prev: unknown) => unknown)(this.values[idx])
          : update
      },
    ]
  }

  ref(initial: unknown): { current: unknown } {
    const idx = this.index++
    this.values[idx] ??= { current: initial }
    return this.values[idx] as { current: unknown }
  }

  effect(fn: () => void | (() => void)): void {
    const idx = this.index++
    if (!this.ranEffects.has(idx)) {
      this.ranEffects.add(idx)
      this.pendingEffects.push(fn)
    }
  }

  id(): string {
    return 'test-id'
  }

  render<T>(fn: () => T): T {
    this.index = 0
    const prev = env.runner
    env.runner = this
    try {
      return fn()
    } finally {
      env.runner = prev
    }
  }

  flushEffects(): void {
    const queue = this.pendingEffects.splice(0)
    for (const fn of queue) fn()
  }
}

interface ElementNode {
  type: unknown
  props?: Record<string, unknown>
}

function isElement(value: unknown): value is ElementNode {
  return Boolean(value) && typeof value === 'object' && 'type' in (value as Record<string, unknown>)
}

function textOf(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (isElement(node)) return textOf(node.props?.children)
  return ''
}

function availabilityReport(available: EngineId[], defaultEngine: EngineId = 'halo'): EngineAvailabilityReport {
  return {
    defaultEngine,
    activeEngine: available.includes(defaultEngine) ? defaultEngine : null,
    degradedFrom: null,
    engines: ENGINE_IDS.map(engineId => ({
      engineId,
      available: available.includes(engineId),
      version: available.includes(engineId) ? '1.11.0' : '',
      fingerprint: '',
    })),
  }
}

function makeInstallation(selectedPath = '/old/pi', stamp = 'stamp-old'): LocalEngineInstallation {
  return {
    selectedPath,
    version: '1.11.0',
    stamp,
  }
}

function makeConfig(sdkEngine: EngineId, piPath = '/old/pi', stamp = 'stamp-old'): HaloConfig {
  return {
    agent: {
      maxTurns: DEFAULT_MAX_TURNS,
      sdkEngine,
      piRuntime: makeInstallation(piPath, stamp),
    },
  } as HaloConfig
}

/**
 * Mounts AdvancedSection with genuine child mount/unmount semantics for
 * LocalEnginePanel so collapsing and reopening the Pi card resets panel-local state.
 */
function mountAdvancedSection(initialConfig: HaloConfig) {
  let currentConfig: HaloConfig = initialConfig
  const setConfig = vi.fn((next: HaloConfig) => { currentConfig = next })
  const parentRunner = new ComponentRunner()
  let panelRunner: ComponentRunner | null = null

  function expand(node: unknown, seenPanel: { mounted: boolean }): ElementNode[] {
    if (Array.isArray(node)) return node.flatMap(child => expand(child, seenPanel))
    if (!isElement(node)) return []
    if (node.type === LocalEnginePanel) {
      seenPanel.mounted = true
      panelRunner ??= new ComponentRunner()
      const rendered = panelRunner.render(() => LocalEnginePanel(node.props as never))
      return expand(rendered, seenPanel)
    }
    if (typeof node.type === 'function') {
      const rendered = (node.type as (props: unknown) => unknown)(node.props)
      return expand(rendered, seenPanel)
    }
    return [node, ...expand(node.props?.children, seenPanel)]
  }

  function draw(): ElementNode[] {
    const seenPanel = { mounted: false }
    const tree = parentRunner.render(() => AdvancedSection({ config: currentConfig, setConfig }))
    parentRunner.flushEffects()
    const list = expand(tree, seenPanel)
    if (!seenPanel.mounted) panelRunner = null
    return list
  }

  return {
    draw,
    setConfig,
    getConfig: () => currentConfig,
  }
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0))
const alerts = (list: ElementNode[]) => list.filter(n => n.props?.role === 'alert').map(textOf)
const statuses = (list: ElementNode[]) => list.filter(n => n.props?.role === 'status').map(textOf)
const buttonByLabel = (list: ElementNode[], label: string) =>
  list.find(n => n.type === 'button' && (textOf(n).trim() === label || n.props?.['aria-label'] === label))
const radio = (list: ElementNode[], engineId: EngineId) =>
  list.find(n => n.type === 'input' && n.props?.type === 'radio' && n.props?.value === engineId)
const pathInput = (list: ElementNode[]) =>
  list.find(n => n.type === 'input' && n.props?.['aria-label'] === 'Pi executable path')

const RECOVERY_NOTICE = 'Pi connection was saved. Reopen settings to refresh its status.'
const MOVED_WARNING = 'This installation changed or moved. Reconnect it to use Pi.'

beforeEach(() => {
  env.getEngineAvailability.mockReset()
  env.getConfig.mockReset()
  env.setConfig.mockReset()
  env.scanLocalEngine.mockReset()
  env.connectLocalEngine.mockReset()
  env.recordExternalRuntimeIntent.mockReset()
  env.reloadEngineStore.mockReset()
  env.reloadEngineStore.mockResolvedValue(undefined)
  for (const key of Object.keys(env.runtimeOnUse)) delete env.runtimeOnUse[key]
})

describe('Pi availability refresh and recovery in AdvancedSection', () => {
  it('retains the recovery notice across collapse, reopen, and scan without resurrecting the moved warning', async () => {
    env.getEngineAvailability
      .mockResolvedValueOnce({ success: true, data: availabilityReport(['halo']) })
      .mockResolvedValueOnce({ success: false })
    env.connectLocalEngine.mockResolvedValue({ success: true })
    env.getConfig.mockResolvedValue({ success: true, data: makeConfig('halo', '/new/pi') })
    env.scanLocalEngine.mockResolvedValue({ success: true, data: ['/new/pi'] })

    const screen = mountAdvancedSection(makeConfig('halo', '/old/pi'))
    let list = screen.draw()
    await flush()

    // Open the Pi card: initially shows the moved-installation warning.
    ;(buttonByLabel(list, 'Set up Pi')!.props!.onClick as () => void)()
    list = screen.draw()
    expect(alerts(list)).toContain(MOVED_WARNING)

    // Enter a new path and connect: save succeeds, post-connect availability refresh fails.
    ;(pathInput(list)!.props!.onChange as (e: { target: { value: string } }) => void)({ target: { value: '/new/pi' } })
    list = screen.draw()
    ;(buttonByLabel(list, 'Connect')!.props!.onClick as () => void)()
    await flush()
    list = screen.draw()

    expect(alerts(list)).not.toContain(MOVED_WARNING)
    expect(statuses(list).filter(msg => msg === RECOVERY_NOTICE)).toHaveLength(1)

    // Collapse the Pi card (unmounts LocalEnginePanel): recovery notice stays visible in the parent.
    ;(buttonByLabel(list, 'Set up Pi')!.props!.onClick as () => void)()
    list = screen.draw()
    expect(pathInput(list)).toBeUndefined()
    expect(statuses(list).filter(msg => msg === RECOVERY_NOTICE)).toHaveLength(1)

    // Reopen the Pi card (remounts LocalEnginePanel) and run a scan: moved warning stays suppressed, notice stays once.
    ;(buttonByLabel(list, 'Set up Pi')!.props!.onClick as () => void)()
    list = screen.draw()
    expect(alerts(list)).not.toContain(MOVED_WARNING)
    expect(statuses(list).filter(msg => msg === RECOVERY_NOTICE)).toHaveLength(1)

    ;(buttonByLabel(list, 'Scan for installations')!.props!.onClick as () => void)()
    await flush()
    list = screen.draw()
    expect(alerts(list)).not.toContain(MOVED_WARNING)
    expect(statuses(list).filter(msg => msg === RECOVERY_NOTICE)).toHaveLength(1)
  })

  it('refreshes stale Pi status when clicking Pi to select it, without needing to reconnect', async () => {
    env.getEngineAvailability
      .mockResolvedValueOnce({ success: true, data: availabilityReport(['halo']) })
      .mockRejectedValueOnce(new Error('transient refresh failure'))
      .mockResolvedValueOnce({ success: true, data: availabilityReport(['halo', 'pi']) })
      .mockResolvedValueOnce({ success: true, data: availabilityReport(['halo', 'pi'], 'pi') })
    env.connectLocalEngine.mockResolvedValue({ success: true })
    env.getConfig.mockResolvedValue({ success: true, data: makeConfig('halo', '/new/pi') })
    env.setConfig.mockResolvedValue({ success: true, data: makeConfig('pi', '/new/pi') })

    const screen = mountAdvancedSection(makeConfig('halo', '/old/pi'))
    let list = screen.draw()
    await flush()

    // Connect Pi while post-connect refresh rejects, then collapse the card.
    ;(buttonByLabel(list, 'Set up Pi')!.props!.onClick as () => void)()
    list = screen.draw()
    ;(pathInput(list)!.props!.onChange as (e: { target: { value: string } }) => void)({ target: { value: '/new/pi' } })
    list = screen.draw()
    ;(buttonByLabel(list, 'Connect')!.props!.onClick as () => void)()
    await flush()
    list = screen.draw()
    expect(statuses(list)).toContain(RECOVERY_NOTICE)

    ;(buttonByLabel(list, 'Set up Pi')!.props!.onClick as () => void)()
    list = screen.draw()
    expect(statuses(list)).toContain(RECOVERY_NOTICE)

    // Clicking Pi refreshes availability, saves sdkEngine: 'pi', reloads the engine store, and clears the recovery notice.
    ;(radio(list, 'pi')!.props!.onChange as () => void)()
    await flush()
    list = screen.draw()

    expect(env.setConfig).toHaveBeenCalledWith({ agent: { sdkEngine: 'pi' } })
    expect(env.reloadEngineStore).toHaveBeenCalledTimes(1)
    expect(radio(list, 'pi')!.props!.checked).toBe(true)
    expect(statuses(list)).not.toContain(RECOVERY_NOTICE)
    expect(alerts(list)).not.toContain(MOVED_WARNING)
  })

  it('keeps the recovery notice and skips saving Pi when selection-time refresh fails again', async () => {
    env.getEngineAvailability
      .mockResolvedValueOnce({ success: true, data: availabilityReport(['halo']) })
      .mockResolvedValueOnce({ success: false })
      .mockResolvedValueOnce({ success: false })
    env.connectLocalEngine.mockResolvedValue({ success: true })
    env.getConfig.mockResolvedValue({ success: true, data: makeConfig('halo', '/new/pi') })

    const screen = mountAdvancedSection(makeConfig('halo', '/old/pi'))
    let list = screen.draw()
    await flush()

    ;(buttonByLabel(list, 'Set up Pi')!.props!.onClick as () => void)()
    list = screen.draw()
    ;(pathInput(list)!.props!.onChange as (e: { target: { value: string } }) => void)({ target: { value: '/new/pi' } })
    list = screen.draw()
    ;(buttonByLabel(list, 'Connect')!.props!.onClick as () => void)()
    await flush()
    list = screen.draw()

    // Collapse, then click Pi while availability still fails.
    ;(buttonByLabel(list, 'Set up Pi')!.props!.onClick as () => void)()
    list = screen.draw()
    ;(radio(list, 'pi')!.props!.onChange as () => void)()
    await flush()
    list = screen.draw()

    expect(env.setConfig).not.toHaveBeenCalled()
    expect(radio(list, 'halo')!.props!.checked).toBe(true)
    expect(statuses(list).filter(msg => msg === RECOVERY_NOTICE)).toHaveLength(1)
  })

  it('recovers when Pi is already selected and the user clicks Pi after a failed refresh', async () => {
    env.getEngineAvailability
      .mockResolvedValueOnce({ success: true, data: availabilityReport(['halo'], 'pi') })
      .mockResolvedValueOnce({ success: false })
      .mockResolvedValueOnce({ success: true, data: availabilityReport(['halo', 'pi'], 'pi') })
      .mockResolvedValueOnce({ success: true, data: availabilityReport(['halo', 'pi'], 'pi') })
    env.connectLocalEngine.mockResolvedValue({ success: true })
    env.getConfig.mockResolvedValue({ success: true, data: makeConfig('pi', '/new/pi') })
    env.setConfig.mockResolvedValue({ success: true, data: makeConfig('pi', '/new/pi') })

    const screen = mountAdvancedSection(makeConfig('pi', '/old/pi'))
    let list = screen.draw()
    await flush()
    list = screen.draw()

    // Pi card opens by default when Pi is the configured engine.
    expect(alerts(list)).toContain(MOVED_WARNING)

    ;(pathInput(list)!.props!.onChange as (e: { target: { value: string } }) => void)({ target: { value: '/new/pi' } })
    list = screen.draw()
    ;(buttonByLabel(list, 'Connect')!.props!.onClick as () => void)()
    await flush()
    list = screen.draw()
    expect(statuses(list)).toContain(RECOVERY_NOTICE)

    // Collapse, then click the already-checked Pi radio (fires onClick).
    ;(buttonByLabel(list, 'Set up Pi')!.props!.onClick as () => void)()
    list = screen.draw()
    expect(statuses(list)).toContain(RECOVERY_NOTICE)

    ;(radio(list, 'pi')!.props!.onClick as () => void)()
    await flush()
    list = screen.draw()

    expect(env.setConfig).toHaveBeenCalledWith({ agent: { sdkEngine: 'pi' } })
    expect(env.reloadEngineStore).toHaveBeenCalledTimes(1)
    expect(statuses(list)).not.toContain(RECOVERY_NOTICE)
    expect(alerts(list)).not.toContain(MOVED_WARNING)
  })

  it('clears the recovery notice and shows the moved warning when selection-time refresh confirms Pi is still unavailable', async () => {
    env.getEngineAvailability
      .mockResolvedValueOnce({ success: true, data: availabilityReport(['halo']) })
      .mockResolvedValueOnce({ success: false })
      .mockResolvedValueOnce({ success: true, data: availabilityReport(['halo']) })
    env.connectLocalEngine.mockResolvedValue({ success: true })
    env.getConfig.mockResolvedValue({ success: true, data: makeConfig('halo', '/new/pi') })

    const screen = mountAdvancedSection(makeConfig('halo', '/old/pi'))
    let list = screen.draw()
    await flush()

    ;(buttonByLabel(list, 'Set up Pi')!.props!.onClick as () => void)()
    list = screen.draw()
    ;(pathInput(list)!.props!.onChange as (e: { target: { value: string } }) => void)({ target: { value: '/new/pi' } })
    list = screen.draw()
    ;(buttonByLabel(list, 'Connect')!.props!.onClick as () => void)()
    await flush()
    list = screen.draw()
    expect(statuses(list)).toContain(RECOVERY_NOTICE)

    ;(radio(list, 'pi')!.props!.onChange as () => void)()
    await flush()
    list = screen.draw()

    expect(env.setConfig).not.toHaveBeenCalled()
    expect(statuses(list)).not.toContain(RECOVERY_NOTICE)
    expect(alerts(list)).toContain(MOVED_WARNING)
  })

  it('distinguishes persist failures from executable path errors and retains the typed path without raw errors', async () => {
    env.getEngineAvailability.mockResolvedValue({ success: true, data: availabilityReport(['halo']) })
    env.connectLocalEngine
      .mockResolvedValueOnce({ success: false, code: 'persist', error: 'EACCES /secret/config.json' })
      .mockResolvedValueOnce({ success: false, error: 'ENOENT /raw/path' })

    const screen = mountAdvancedSection(makeConfig('halo', '/old/pi'))
    let list = screen.draw()
    await flush()

    ;(buttonByLabel(list, 'Set up Pi')!.props!.onClick as () => void)()
    list = screen.draw()
    ;(pathInput(list)!.props!.onChange as (e: { target: { value: string } }) => void)({ target: { value: '/typed/pi' } })
    list = screen.draw()

    ;(buttonByLabel(list, 'Connect')!.props!.onClick as () => void)()
    await flush()
    list = screen.draw()
    expect(statuses(list)).toContain('Could not save Pi connection. Check that the Halo configuration file is writable and try again.')
    expect(statuses(list).join(' ')).not.toContain('EACCES')
    expect(pathInput(list)!.props!.value).toBe('/typed/pi')

    ;(buttonByLabel(list, 'Connect')!.props!.onClick as () => void)()
    await flush()
    list = screen.draw()
    expect(statuses(list)).toContain('Could not connect Pi. Check the executable path and try again.')
    expect(statuses(list).join(' ')).not.toContain('ENOENT')
    expect(pathInput(list)!.props!.value).toBe('/typed/pi')
  })

  it('keeps CC and Codex handleRuntimeReady non-throwing on availability failure and still reloads the engine store', async () => {
    env.getEngineAvailability
      .mockResolvedValueOnce({ success: true, data: availabilityReport(['halo']) })
      .mockResolvedValueOnce({ success: false })
    env.getConfig.mockResolvedValue({ success: true, data: makeConfig('codex') })

    const screen = mountAdvancedSection(makeConfig('halo'))
    let list = screen.draw()
    await flush()

    ;(buttonByLabel(list, 'Set up Codex')!.props!.onClick as () => void)()
    list = screen.draw()
    const onUse = env.runtimeOnUse.codex
    expect(onUse).toBeTypeOf('function')

    await expect(onUse!()).resolves.toBe(true)
    expect(screen.setConfig).toHaveBeenCalled()
    expect(env.reloadEngineStore).toHaveBeenCalledTimes(1)
  })

  it.each(['codex', 'anthropic'] as const)(
    'does not cancel a later %s default choice when pending Pi Connect finishes before intent acknowledgement',
    async targetEngine => {
      const deferred = <T,>() => {
        let resolve!: (value: T) => void
        const promise = new Promise<T>(r => { resolve = r })
        return { promise, resolve }
      }
      const piConnect = deferred<{ success: boolean; data: LocalEngineInstallation }>()
      const intentAck = deferred<{ success: boolean }>()

      env.getEngineAvailability
        .mockResolvedValueOnce({ success: true, data: availabilityReport(['halo', 'codex', 'anthropic']) })
        .mockResolvedValueOnce({ success: true, data: availabilityReport(['halo', 'codex', 'anthropic', 'pi']) })
        .mockResolvedValueOnce({ success: true, data: availabilityReport(['halo', 'codex', 'anthropic', 'pi'], targetEngine) })
      env.connectLocalEngine.mockReturnValue(piConnect.promise)
      env.recordExternalRuntimeIntent.mockReturnValue(intentAck.promise)
      env.setConfig.mockResolvedValue({ success: true, data: makeConfig(targetEngine, '/new/pi') })

      const screen = mountAdvancedSection(makeConfig('halo', '/old/pi'))
      let list = screen.draw()
      await flush()

      // Start connecting Pi (version probe stays pending).
      ;(buttonByLabel(list, 'Set up Pi')!.props!.onClick as () => void)()
      list = screen.draw()
      ;(pathInput(list)!.props!.onChange as (e: { target: { value: string } }) => void)({ target: { value: '/new/pi' } })
      list = screen.draw()
      ;(buttonByLabel(list, 'Connect')!.props!.onClick as () => void)()
      list = screen.draw()

      // While Pi Connect is still pending, select already-connected Codex or Claude Code.
      ;(radio(list, targetEngine)!.props!.onChange as () => void)()
      list = screen.draw()
      expect(pathInput(list)).toBeUndefined()

      // Let Pi Connect succeed BEFORE the other engine's intent acknowledgement returns.
      piConnect.resolve({
        success: true,
        data: makeInstallation('/new/pi', 'stamp-new'),
      })
      await flush()

      // Now let the intent acknowledgement return: selection must proceed and save once.
      intentAck.resolve({ success: true })
      await flush()
      list = screen.draw()

      expect(env.setConfig).toHaveBeenCalledTimes(1)
      expect(env.setConfig).toHaveBeenCalledWith({ agent: { sdkEngine: targetEngine } })
      expect(radio(list, targetEngine)!.props!.checked).toBe(true)
      expect(screen.getConfig().agent?.sdkEngine).toBe(targetEngine)
      expect(screen.getConfig().agent?.piRuntime?.selectedPath).toBe('/new/pi')
    }
  )

  it('does not restore an older default engine when Pi Connect refresh settles after another choice is saved', async () => {
    const deferred = <T,>() => {
      let resolve!: (value: T) => void
      const promise = new Promise<T>(r => { resolve = r })
      return { promise, resolve }
    }
    const piConnect = deferred<{ success: boolean }>()
    const staleConfigRead = deferred<{ success: boolean; data: HaloConfig }>()

    env.getEngineAvailability
      .mockResolvedValueOnce({ success: true, data: availabilityReport(['halo', 'codex']) })
      .mockResolvedValueOnce({ success: true, data: availabilityReport(['halo', 'codex'], 'codex') })
      .mockResolvedValueOnce({ success: true, data: availabilityReport(['halo', 'codex', 'pi'], 'codex') })
    env.connectLocalEngine.mockReturnValue(piConnect.promise)
    env.recordExternalRuntimeIntent.mockResolvedValue({ success: true })
    env.setConfig.mockResolvedValue({ success: true, data: makeConfig('codex', '/old/pi') })
    env.getConfig.mockReturnValue(staleConfigRead.promise)

    const screen = mountAdvancedSection(makeConfig('halo', '/old/pi'))
    let list = screen.draw()
    await flush()

    ;(buttonByLabel(list, 'Set up Pi')!.props!.onClick as () => void)()
    list = screen.draw()
    ;(pathInput(list)!.props!.onChange as (e: { target: { value: string } }) => void)({ target: { value: '/new/pi' } })
    list = screen.draw()
    ;(buttonByLabel(list, 'Connect')!.props!.onClick as () => void)()
    list = screen.draw()

    // Select Codex and let it finish saving before Pi's fallback config snapshot arrives.
    ;(radio(list, 'codex')!.props!.onChange as () => void)()
    await flush()
    list = screen.draw()
    expect(radio(list, 'codex')!.props!.checked).toBe(true)
    expect(screen.getConfig().agent?.sdkEngine).toBe('codex')

    // Pi Connect finishes without inline data, and its fallback snapshot still carries the older sdkEngine: 'halo'.
    piConnect.resolve({ success: true })
    staleConfigRead.resolve({ success: true, data: makeConfig('halo', '/new/pi') })
    await flush()
    list = screen.draw()

    expect(radio(list, 'codex')!.props!.checked).toBe(true)
    expect(screen.getConfig().agent?.sdkEngine).toBe('codex')
    expect(screen.getConfig().agent?.piRuntime?.selectedPath).toBe('/new/pi')
  })
})
