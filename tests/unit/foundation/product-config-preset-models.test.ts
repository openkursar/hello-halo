/**
 * A preset login entry names the models it prefers; the build's list reaches the
 * login screens exactly as written, and the schema documents the field.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

const env = vi.hoisted(() => ({ root: '' }))
vi.mock('electron', () => ({ app: { getAppPath: () => env.root, isPackaged: true } }))

beforeEach(() => {
  env.root = mkdtempSync(join(tmpdir(), 'halo-product-preset-'))
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(env.root, { recursive: true, force: true })
})

describe('preferred models of a preset entry', () => {
  it('reach the login screens as written, with no shipped model list', async () => {
    const preset = { baseUrl: 'http://gateway.example/v1', apiType: 'chat_completions', preferredModels: ['first', 'second'] }
    writeFileSync(join(env.root, 'product.json'), JSON.stringify({
      authProviders: [{ type: 'gateway', displayName: 'Gateway', description: '', icon: 'landmark', iconBgColor: '#000000', recommended: false, enabled: true, preset }],
    }))
    vi.resetModules()
    const { getEnabledAuthProviderConfigs } = await import('../../../src/main/services/ai-sources/auth-loader')
    const [entry] = getEnabledAuthProviderConfigs()
    expect(entry.preset).toEqual(preset)
    expect(entry.preset?.fallbackModels).toBeUndefined()
  })

  it('are described in the product schema as a list of ids', () => {
    const schema = JSON.parse(readFileSync(join(__dirname, '../../../product.schema.json'), 'utf8'))
    const field = schema.properties.authProviders.items.properties.preset.properties.preferredModels
    expect(field.type).toBe('array')
    expect(field.items).toEqual({ type: 'string' })
  })
})
