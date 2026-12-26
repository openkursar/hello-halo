import { beforeEach, describe, expect, it, vi } from 'vitest'

const policy = vi.hoisted(() => ({ mode: 'allowlist', allowlist: ['*.builtin.example'], userExtensible: true }))
vi.mock('../../../src/main/foundation/product-config', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/main/foundation/product-config')>(),
  loadProductConfig: () => ({ browserPolicy: policy }),
  getDataFolderName: () => 'halo',
}))

// Reload the policy cache and the configuration service against the same isolated home.
async function reopen() {
  vi.resetModules()
  return import('../../../src/main/services/browser-policy.service')
}

beforeEach(() => { policy.userExtensible = true })

describe('browser policy after reopening Halo', () => {
  it('retains additions and removals without extending certificate trust or replacing built-in entries', async () => {
    const initial = await reopen()
    const url = 'https://portal.example/report'
    expect(initial.isUrlAllowedByPolicy(url)).toBe(false)
    initial.addCustomAllowlistEntry('https://Portal.Example/login')
    initial.addCustomAllowlistEntry('10.0.0.0/8')

    const added = await reopen()
    expect(added.getBrowserPolicyView()).toEqual({
      editable: true,
      builtinPatterns: ['*.builtin.example'],
      customPatterns: ['portal.example', '10.0.0.0/8'],
    })
    expect(added.isUrlAllowedByPolicy(url)).toBe(true)
    expect(added.isHostnameTrustedForCertificates(url)).toBe(false)
    expect(added.isUrlAllowedByPolicy('https://10.1.2.3/')).toBe(true)
    added.removeCustomAllowlistEntry('portal.example')

    const removed = await reopen()
    expect(removed.isUrlAllowedByPolicy(url)).toBe(false)
    expect(removed.isUrlAllowedByPolicy('https://10.1.2.3/')).toBe(true)
    expect(removed.isUrlAllowedByPolicy('https://app.builtin.example/')).toBe(true)
    expect(removed.getBrowserPolicyView().customPatterns).toEqual(['10.0.0.0/8'])
  })

  it('does not activate or change saved entries when the next build disallows editing', async () => {
    const initial = await reopen()
    initial.addCustomAllowlistEntry('portal.example')
    policy.userExtensible = false

    const locked = await reopen()
    expect(locked.getBrowserPolicyView()).toEqual({ editable: false, builtinPatterns: ['*.builtin.example'], customPatterns: [] })
    expect(locked.isUrlAllowedByPolicy('https://portal.example/')).toBe(false)
    expect(() => locked.removeCustomAllowlistEntry('portal.example')).toThrowError(
      expect.objectContaining({ code: 'BROWSER_ALLOWLIST_NOT_EDITABLE' }),
    )

    policy.userExtensible = true
    expect((await reopen()).getBrowserPolicyView().customPatterns).toEqual(['portal.example'])
  })
})
