import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { EngineAvailabilityReport } from '../../../src/renderer/types'
import type { EngineId } from '../../../src/shared/types/engine'
import type { RuntimeId, RuntimeInstallation, RuntimeStatus } from '../../../src/shared/types/external-runtime'

const env = vi.hoisted(() => ({
  settingsFocus: null as 'claude-code' | 'codex' | 'proxy' | null,
  sdkEngine: 'halo' as string,
  status: null as RuntimeStatus | null,
  remote: false,
}))

vi.mock('../../../src/renderer/i18n', () => ({ useTranslation: () => ({ t: (text: string, args?: Record<string, string>) => text.replace(/{{(\w+)}}/g, (_, key) => args?.[key] ?? key) }) }))
vi.mock('../../../src/renderer/api', () => ({ api: { isRemoteMode: () => env.remote, getEngineAvailability: vi.fn(() => new Promise(() => {})) } }))
vi.mock('../../../src/renderer/api/transport', () => ({ isElectron: () => true }))
vi.mock('../../../src/renderer/stores/app.store', () => {
  const state = () => ({ settingsFocus: env.settingsFocus, openExternalRuntimeSettings: vi.fn() })
  const useAppStore = (selector: (value: unknown) => unknown) => selector(state())
  useAppStore.getState = state
  return { useAppStore }
})
vi.mock('../../../src/renderer/stores/engine.store', () => ({ useEngineStore: { getState: () => ({ reload: vi.fn() }) } }))
vi.mock('../../../src/renderer/components/settings/CLIConfigSection', () => ({ CLIConfigSection: () => null }))
vi.mock('../../../src/renderer/components/settings/external-runtime/use-runtime', () => ({
  isInstalling: () => false,
  useRuntime: () => ({ status: env.status, operation: null, installing: false, loading: false, loadFailed: false, failure: null, notice: null, scan: vi.fn(), probe: vi.fn(), select: vi.fn(), install: vi.fn(), refresh: vi.fn(), reload: vi.fn(), cancel: vi.fn() }),
}))

import { listEngineChoices, resolveEnginePick } from '../../../src/renderer/components/ai-config/engine-choices'
import { AdvancedSection } from '../../../src/renderer/components/settings/AdvancedSection'
import { RuntimeSection } from '../../../src/renderer/components/settings/external-runtime/RuntimeSection'
import { AppEngineUnavailableNotice } from '../../../src/renderer/components/apps/AppEngineUnavailableNotice'

function report(available: EngineId[]): EngineAvailabilityReport {
  return {
    defaultEngine: 'halo', activeEngine: 'halo', degradedFrom: null,
    engines: (['anthropic', 'halo', 'codex', 'dsh'] as const).map(engineId => ({ engineId, available: available.includes(engineId), version: '', fingerprint: '' })),
  }
}

function runtimeStatus(runtimeId: RuntimeId, installations: RuntimeInstallation[] = []): RuntimeStatus {
  return {
    recommendedVersion: runtimeId === 'codex' ? '0.132.0' : '2.1.310',
    sourceId: 'official', sources: [{ id: 'official', name: 'Official', baseUrl: 'https://example.test' }],
    installations, selected: null, install: { phase: 'idle', downloadedBytes: 0 },
    catalogTruncated: false, installVersion: runtimeId === 'codex' ? '0.132.0' : '2.1.310',
    recommendedRange: '', verifiedVersions: [],
  }
}

const kinds = (choices: ReturnType<typeof listEngineChoices>) => Object.fromEntries(choices.map(choice => [choice.engineId, choice.kind]))

describe('which engines a picker lists', () => {
  it('offers to set up Claude Code and Codex on the desktop and leaves out engines nobody can fix here', () => {
    const choices = listEngineChoices({ report: report(['halo']), remote: false })
    expect(kinds(choices)).toEqual({ anthropic: 'set-up', halo: 'ready', codex: 'set-up' })
    expect(choices.map(choice => choice.engineId)).toEqual(['anthropic', 'halo', 'codex'])
  })

  it('lists every engine that runs as ready', () => {
    expect(kinds(listEngineChoices({ report: report(['anthropic', 'halo', 'codex', 'dsh']), remote: false })))
      .toEqual({ anthropic: 'ready', halo: 'ready', codex: 'ready', dsh: 'ready' })
  })

  it('offers no setup on a remote client, where installations cannot be set up', () => {
    expect(kinds(listEngineChoices({ report: report(['halo', 'dsh']), remote: true }))).toEqual({ halo: 'ready', dsh: 'ready' })
  })

  it('keeps a saved engine listed but not pickable when it cannot be set up here', () => {
    expect(kinds(listEngineChoices({ report: report(['halo']), remote: false, saved: 'dsh' })).dsh).toBe('unavailable')
    expect(kinds(listEngineChoices({ report: report(['halo']), remote: true, saved: 'codex' })).codex).toBe('unavailable')
    expect(kinds(listEngineChoices({ report: report(['halo']), remote: false, saved: 'codex' })).codex).toBe('set-up')
  })

  it('lists every engine while availability is still unknown', () => {
    expect(listEngineChoices({ report: null, remote: false })).toHaveLength(4)
  })
})

describe('picking an entry', () => {
  const choices = listEngineChoices({ report: report(['halo', 'dsh']), remote: false })

  it('opens setup for an engine that is not set up and chooses no engine', () => {
    expect(resolveEnginePick(choices, 'codex')).toEqual({ action: 'set-up', runtimeId: 'codex' })
    expect(resolveEnginePick(choices, 'anthropic')).toEqual({ action: 'set-up', runtimeId: 'anthropic' })
  })

  it('chooses an engine that runs, or the default for the empty entry', () => {
    expect(resolveEnginePick(choices, 'dsh')).toEqual({ action: 'choose', engineId: 'dsh' })
    expect(resolveEnginePick(choices, '')).toEqual({ action: 'choose', engineId: undefined })
  })
})

describe('arriving in Settings from an engine picker', () => {
  beforeEach(() => { env.status = null; env.sdkEngine = 'halo' })
  const render = () => renderToStaticMarkup(createElement(AdvancedSection, { config: { agent: { sdkEngine: env.sdkEngine } } as never, setConfig: vi.fn() }))

  it.each([['codex', 'Codex setup', 'Claude Code setup'], ['claude-code', 'Claude Code setup', 'Codex setup']] as const)('opens the %s card', (focus, shown, hidden) => {
    env.settingsFocus = focus
    const html = render()
    expect(html).toContain(`aria-label="${shown}"`)
    expect(html).not.toContain(`aria-label="${hidden}"`)
  })

  it('opens no setup card when Settings is opened directly', () => {
    env.settingsFocus = null
    const html = render()
    expect(html).not.toContain('aria-label="Codex setup"')
    expect(html).not.toContain('aria-label="Claude Code setup"')
  })
})

describe.each(['anthropic', 'codex'] as const)('%s setup card', runtimeId => {
  const name = runtimeId === 'codex' ? 'Codex' : 'Claude Code'
  const render = () => renderToStaticMarkup(createElement(RuntimeSection, { runtimeId, id: 'panel', onUse: vi.fn(), onClose: vi.fn(), configured: false }))

  it('puts this computer first and open, with downloading folded last', () => {
    env.status = runtimeStatus(runtimeId)
    const html = render()
    const local = html.indexOf(`Use ${name} on this computer`)
    const download = html.indexOf(`Not installed? Download recommended version ${env.status.recommendedVersion}`)
    expect(local).toBeGreaterThan(-1)
    expect(download).toBeGreaterThan(local)
    expect(html).toContain('Halo uses it as it is and will not change its files.')
    expect(html).toMatch(/<details open="" class="group\/local/)
    expect(html).toMatch(/<details class="group\/download/)
    expect(html.indexOf('Install recommended version')).toBeGreaterThan(download)
    expect(html).not.toContain('installations added yet')
    expect(html).not.toContain('Scanning…')
  })

  it('lists known installations on top and folds both ways to add another', () => {
    env.status = runtimeStatus(runtimeId, [{ path: '/fixture/runtime', version: runtimeStatus(runtimeId).recommendedVersion, compatibility: 'verified', managed: false, recommended: true }])
    const html = render()
    expect(html).toContain('Installed versions')
    expect(html).toContain(`aria-label="${name} ${env.status.recommendedVersion}"`)
    expect(html).toContain('Use this version')
    expect(html).toContain('/fixture/runtime')
    expect(html.indexOf('Installed versions')).toBeLessThan(html.indexOf(`Use ${name} on this computer`))
    expect(html).toMatch(/<details class="group\/local/)
    expect(html).toMatch(/<details class="group\/download/)
    expect(html).toContain('Download a version')
  })
})

describe('a digital human whose engine cannot run', () => {
  beforeEach(() => { env.remote = false })
  const render = (engineId: EngineId, label: string) => renderToStaticMarkup(createElement(AppEngineUnavailableNotice, { engineId, label }))

  it('says what stops before offering to set the engine up', () => {
    const html = render('codex', 'Codex SDK')
    const consequence = html.indexOf('Codex SDK is not set up yet, so this digital human cannot reply or run its tasks. Your choice is kept.')
    expect(consequence).toBeGreaterThan(-1)
    expect(html.indexOf('Install or connect Codex')).toBeGreaterThan(consequence)
    expect(html).toContain('role="alert"')
    expect(html.toLowerCase()).not.toContain('unavailable')
  })

  it('points a remote client to the desktop app on the host', () => {
    env.remote = true
    const html = render('anthropic', 'Claude Code')
    expect(html).toContain('Claude Code is not set up yet, so this digital human cannot reply or run its tasks.')
    expect(html).toContain('Manage Claude Code in the desktop app hosting Halo.')
    expect(html).not.toContain('Install or connect')
  })

  it('asks for another engine when this one cannot be set up here', () => {
    const html = render('dsh', 'DeepSeek dsh')
    expect(html).toContain('This digital human cannot reply or run its tasks for now. Your choice is kept.')
    expect(html).toContain('DeepSeek dsh cannot run here. Choose another engine.')
  })
})
