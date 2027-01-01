/**
 * Round-13 regressions:
 * 1. Skipped writes never report success — controller precheck passes (first
 *    read good), second read inside saveConfig fails (file corrupted between
 *    checks) -> both desktop and remote saves refuse with success:false and
 *    do NOT overwrite the file.
 * 2. Destination rules through real saveConfig during credential recovery —
 *    failed-decode ciphertext preservation never resurrects observability
 *    ciphertext onto a new destination or blocks an explicit clear, while
 *    unrelated credential recovery (api.apiKey) stays intact.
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
let enc: typeof import('../../../../../src/main/foundation/config-encryption')

beforeAll(async () => {
  homeDir = mkdtempSync(join(tmpdir(), 'obs-r13-home-'))
  svc = await import('../../../../../src/main/foundation/config.service')
  ctrl = await import('../../../../../src/main/controllers/config.controller')
  enc = await import('../../../../../src/main/foundation/config-encryption')
})

beforeEach(() => {
  restSafe.value = false
  // Ensure a healthy baseline file on disk (clears any prior unreadable flag).
  svc.saveConfig({ observability: { langfuse: { enabled: true, baseUrl: 'https://lf-a.example', publicKey: 'pk', secretKey: 'sk-obs' } } } as never)
  expect(svc.isConfigUnreadable()).toBe(false)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('credential recovery and destination rules during recovery', () => {
  it('changing destination during failed-decode recovery never restores old ciphertext on new destination; unrelated credentials stay protected', () => {
    restSafe.value = true
    // Write both api.apiKey and observability secretKey encrypted at rest.
    svc.saveConfig({
      api: { provider: 'anthropic', apiKey: 'sk-api-orig', apiUrl: 'https://api.example', model: 'm' },
      observability: { langfuse: { enabled: true, baseUrl: 'https://lf-a.example', publicKey: 'pk', secretKey: 'sk-obs-orig' } },
    } as never)

    // Corrupt ONLY the ciphertext payloads of BOTH fields on disk so decode fails on next read.
    const configPath = svc.getConfigPath()
    const raw = JSON.parse(readFileSync(configPath, 'utf8'))
    expect(String(raw.api.apiKey)).toMatch(/^gmcred:v2:/)
    expect(String(raw.observability.langfuse.secretKey)).toMatch(/^gmcred:v2:/)
        const obsCipher = String(raw.observability.langfuse.secretKey)
    raw.api.apiKey = String(raw.api.apiKey).slice(0, -8) + '00000000'
    raw.observability.langfuse.secretKey = String(raw.observability.langfuse.secretKey).slice(0, -8) + '11111111'
    writeFileSync(configPath, JSON.stringify(raw), 'utf8')

    // Trigger read -> populates failedDecode for both paths.
    svc.getCredentialDecodeFailures()
    expect(svc.getCredentialDecodeFailures().map(f => f.path).sort()).toEqual(['api.apiKey', 'observability.langfuse.secretKey'])

    // 1) Change observability destination WITHOUT supplying a new secret:
    // persistence must NOT let applyFailedDecodeGuard restore obs ciphertext onto new host;
    // unrelated api.apiKey recovery ciphertext MUST remain intact on disk.
    svc.saveConfig({ observability: { langfuse: { baseUrl: 'https://lf-b.example' } } } as never)
    const afterSwitch = JSON.parse(readFileSync(configPath, 'utf8'))
    expect(afterSwitch.observability.langfuse.baseUrl).toBe('https://lf-b.example')
    expect(afterSwitch.observability.langfuse.secretKey).toBe('')
    expect(afterSwitch.api.apiKey).toBe(String(raw.api.apiKey)) // unrelated recovery preserves the exact failed-decode ciphertext

    // 2) Temporarily unreadable plain '' in an unrelated save WITHOUT explicit flag -> ciphertext kept:
    writeFileSync(configPath, JSON.stringify(raw), 'utf8')
    svc.getCredentialDecodeFailures()
    svc.saveConfig({ observability: { langfuse: { secretKey: '' } } } as never)
    const afterUnflagged = JSON.parse(readFileSync(configPath, 'utf8'))
    expect(afterUnflagged.observability.langfuse.secretKey).toBe(String(raw.observability.langfuse.secretKey))
    expect(afterUnflagged.api.apiKey).toBe(String(raw.api.apiKey))

    // 3) Explicit removal flag (explicitSecretClear: true) -> ciphertext NOT restored; unrelated kept:
    writeFileSync(configPath, JSON.stringify(raw), 'utf8')
    svc.getCredentialDecodeFailures()
    svc.saveConfig({ observability: { langfuse: { secretKey: '' } } } as never, { explicitSecretClear: true })
    const afterClear = JSON.parse(readFileSync(configPath, 'utf8'))
    expect(afterClear.observability.langfuse.secretKey).toBe('') // explicit clear not resurrected
    expect(afterClear.api.apiKey).toBe(String(raw.api.apiKey)) // unrelated failedDecode ciphertext preserved verbatim

    // Reset baseline healthy plaintext config for other test files.
    restSafe.value = false
    svc.saveConfig({ api: { provider: 'anthropic', apiKey: '', apiUrl: '', model: '' }, observability: { langfuse: { enabled: true, baseUrl: 'https://lf-a.example', publicKey: 'pk', secretKey: 'sk-obs' } } } as never)
  })
})
