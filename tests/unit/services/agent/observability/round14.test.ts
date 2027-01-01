/**
 * Round-14 main-side regressions:
 * - Commit-time destination CAS for activation & credential/destination edits
 *   via BOTH controller entry points (desktop updateConfig / remote setConfig)
 *   and direct saveConfig with expectedDestination; turning reporting OFF is
 *   never blocked by destination conflict. Two forms with different target
 *   snapshots.
 * - Remote settings changes during credential recovery: full-config save
 *   carrying undecodable '' (no clearSecret flag) preserves ciphertext;
 *   explicit clearSecret:true removes it; destination-change safeguard still
 *   clears it without resurrecting ciphertext.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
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

const restSafe = vi.hoisted(() => ({ value: false }))
vi.mock('../../../../../src/main/foundation/credential-safety', () => ({
  isCredentialAtRestSafe: () => restSafe.value,
}))

type ConfigSvc = typeof import('../../../../../src/main/foundation/config.service')
let svc: ConfigSvc
let ctrl: typeof import('../../../../../src/main/controllers/config.controller')

beforeAll(async () => {
  homeDir = mkdtempSync(join(tmpdir(), 'obs-r14-home-'))
  svc = await import('../../../../../src/main/foundation/config.service')
  ctrl = await import('../../../../../src/main/controllers/config.controller')
})

beforeEach(() => {
  restSafe.value = false
  svc.saveConfig({
    observability: { langfuse: { enabled: false, baseUrl: 'https://lf-a.example', publicKey: 'pk-a', secretKey: 'sk-a' } },
  } as never)
})

afterEach(() => {
  restSafe.value = false
  vi.restoreAllMocks()
})

const snapA = JSON.stringify(['langfuse', 'https://lf-a.example'])

describe('commit-time destination check across two target snapshots', () => {
  it('form A (snapshot D1) credential edit after form B moved destination to D2 -> conflict; form A enable after D2 -> conflict', () => {
    // Form B moves destination to D2 with new secret.
    svc.saveConfig({ observability: { langfuse: { baseUrl: 'https://lf-b.example', secretKey: 'sk-b' } } } as never)
    // Form A still believes destination is D1:
    const credEdit = ctrl.updateConfig({
      observability: { langfuse: { publicKey: 'pk-edited-A' }, expectedDestination: snapA },
    }, undefined, true)
    expect(credEdit.success).toBe(false)
    expect(credEdit.code).toBe('CONFIG_DESTINATION_CONFLICT')
    // Activation from A also conflicts.
    const act = ctrl.setConfig({ observability: { langfuse: { enabled: true }, expectedDestination: snapA } })
    expect(act.success).toBe(false)
    expect(act.code).toBe('CONFIG_DESTINATION_CONFLICT')
    // Server destination untouched by rejected edits.
    expect(svc.getConfig().observability?.langfuse?.baseUrl).toBe('https://lf-b.example')
    expect(svc.getConfig().observability?.langfuse?.publicKey).toBe('pk-a')
  })

  it('turning reporting OFF is NEVER blocked even with a stale expectedDestination', () => {
    svc.saveConfig({ observability: { langfuse: { enabled: true, baseUrl: 'https://lf-b.example', secretKey: 'sk-b' } } } as never)
    const r1 = ctrl.updateConfig({ observability: { langfuse: { enabled: false }, expectedDestination: snapA } }, undefined, true)
    expect(r1.success).toBe(true)
    const r2 = ctrl.setConfig({ observability: { langfuse: { enabled: false }, expectedDestination: snapA } })
    expect(r2.success).toBe(true)
  })

  it('matching expectedDestination allows credential/activation edits through both entry points and direct saveConfig', () => {
    const d1 = JSON.stringify(['langfuse', 'https://lf-a.example'])
    expect(ctrl.updateConfig({ observability: { langfuse: { publicKey: 'pk-ok' }, expectedDestination: d1 } }, undefined, true).success).toBe(true)
    expect(ctrl.setConfig({ observability: { langfuse: { enabled: true }, expectedDestination: d1 } }).success).toBe(true)
    expect(() => svc.saveConfig({ observability: { langfuse: { secretKey: 'sk-explicit' } } } as never, { expectedDestination: d1 })).not.toThrow()
  })

  it('control fields expectedDestination and clearSecret are never persisted into config.json', () => {
    ctrl.setConfig({ observability: { langfuse: { enabled: false }, expectedDestination: snapA, clearSecret: true } })
    const raw = JSON.parse(readFileSync(svc.getConfigPath(), 'utf8'))
    expect('expectedDestination' in raw.observability).toBe(false)
    expect('clearSecret' in raw.observability).toBe(false)
  })
})

describe('remote settings changes during failed-decode recovery via controller', () => {
  function corruptObsCipherOnDisk(): string {
    restSafe.value = true
    svc.saveConfig({
      api: { provider: 'anthropic', apiKey: 'sk-api-good', apiUrl: 'https://api.example', model: 'm' },
      observability: { langfuse: { enabled: true, baseUrl: 'https://lf-a.example', publicKey: 'pk', secretKey: 'sk-obs-enc' } },
    } as never)
    const configPath = svc.getConfigPath()
    const raw = JSON.parse(readFileSync(configPath, 'utf8'))
    const apiCipher = String(raw.api.apiKey)
    const obsCorrupted = String(raw.observability.langfuse.secretKey).slice(0, -6) + 'zzzzzz'
    raw.observability.langfuse.secretKey = obsCorrupted
    writeFileSync(configPath, JSON.stringify(raw), 'utf8')
    svc.getCredentialDecodeFailures()
    restSafe.value = false
    return obsCorrupted
  }

  it('remote full-config save with empty secretKey (no clearSecret flag) preserves undecodable ciphertext', () => {
    const preservedCipher = corruptObsCipherOnDisk()
    // Remote full-config save carries '' because failed-decode field in memory is '' (NOT an explicit clear):
    const r = ctrl.setConfig({ observability: { langfuse: { enabled: true, baseUrl: 'https://lf-a.example', publicKey: 'pk', secretKey: '' } } })
    expect(r.success).toBe(true)
    const after = JSON.parse(readFileSync(svc.getConfigPath(), 'utf8'))
    expect(after.observability.langfuse.secretKey).toBe(preservedCipher) // ciphertext preserved for recovery!
    restSafe.value = false
    svc.saveConfig({ api: { provider: 'anthropic', apiKey: '', apiUrl: '', model: '' } } as never)
  })

  it('remote explicit removal clearSecret:true removes it, while destination-change safeguard also clears without resurrection', () => {
    // A) Explicit removal during recovery:
    corruptObsCipherOnDisk()
    const r1 = ctrl.setConfig({ observability: { clearSecret: true } })
    expect(r1.success).toBe(true)
    expect(JSON.parse(readFileSync(svc.getConfigPath(), 'utf8')).observability.langfuse.secretKey).toBe('')
    restSafe.value = false
    svc.saveConfig({ api: { provider: 'anthropic', apiKey: '', apiUrl: '', model: '' } } as never)

    // B) Destination change safeguard during recovery (with '***' too):
    corruptObsCipherOnDisk()
    const r2 = ctrl.setConfig({ observability: { langfuse: { baseUrl: 'https://lf-new.example', secretKey: '***' } } })
    expect(r2.success).toBe(true)
    const stored = JSON.parse(readFileSync(svc.getConfigPath(), 'utf8')).observability.langfuse.secretKey
    expect(stored).toBe('')
    restSafe.value = false
    svc.saveConfig({ api: { provider: 'anthropic', apiKey: '', apiUrl: '', model: '' } } as never)
  })
})
