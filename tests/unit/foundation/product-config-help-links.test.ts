/**
 * Which docs and feedback links a build declares: none unless product.json
 * names them, only http(s) addresses, and a docs root that page paths can be
 * appended to.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

const env = vi.hoisted(() => ({ root: '' }))

vi.mock('electron', () => ({ app: { getAppPath: () => env.root, isPackaged: true } }))

async function linksFor(product: Record<string, unknown>) {
  writeFileSync(join(env.root, 'product.json'), JSON.stringify({ authProviders: [], ...product }))
  vi.resetModules()
  const { getHelpLinks } = await import('../../../src/main/foundation/product-config')
  return getHelpLinks()
}

beforeEach(() => {
  env.root = mkdtempSync(join(tmpdir(), 'halo-product-config-'))
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(env.root, { recursive: true, force: true })
})

describe('getHelpLinks', () => {
  it('declares nothing when the build names no links', async () => {
    expect(await linksFor({})).toEqual({})
  })

  it('uses the links the build names, with a docs root ending in a slash', async () => {
    expect(await linksFor({
      helpLinks: { docsUrl: ' http://intranet.example/docs ', feedbackUrl: 'http://intranet.example/docs/troubleshooting/' }
    })).toEqual({
      docsUrl: 'http://intranet.example/docs/',
      feedbackUrl: 'http://intranet.example/docs/troubleshooting/'
    })
  })

  it('leaves out a link that is empty or not an http(s) address', async () => {
    expect(await linksFor({
      helpLinks: { docsUrl: '', feedbackUrl: 'file:///etc/passwd' }
    })).toEqual({})
    expect(await linksFor({ helpLinks: { docsUrl: 'not a url' } })).toEqual({})
  })
})
