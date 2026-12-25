import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, sign } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import type { CliToolsOverview } from '../../../src/shared/types/cli-tools'
import { acceptance, expect, test as base } from '../fixtures/acceptance-app'
import { navigateToApps } from '../fixtures/helpers'
import { screenshots } from '../fixtures/cli-tools-screenshots'
import { buildBundle, writePackage } from '../../unit/services/cli-tools/helpers'

const target = `${process.platform}-${process.arch}`
const windows = process.platform === 'win32'
const id = 'org.example.compiler'
const command = 'compiler'
const bundleUrl = (version: string) => `/dist/clis/${id}/${version}/bundles/${target}/1.zip`
const localRequire = createRequire(import.meta.url)

type Signature = 'on' | 'off'
interface Delivery {
  product: string
  presets: string
  downloads: string[]
  compilerVersion: string
  publish: (version: '1.0.0' | '2.0.0') => void
}

const test = base.extend<{ signature: Signature; delivery: Delivery }>({
  signature: ['on', { option: true }],
  delivery: async ({ signature }, use, info) => {
    const dir = info.outputPath('distribution')
    const presets = join(dir, 'presets')
    mkdirSync(presets, { recursive: true })
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const key = { keyId: 'local', alg: 'ed25519' }
    if (signature === 'on') {
      writeFileSync(join(presets, 'trusted-keys.json'), JSON.stringify({
        schema: 'halo.cli.trust/1', keys: [{ ...key, publicKey: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64') }],
      }))
    }
    // Both packages use the repository's compiler; their guides identify which delivery is active.
    const compiler = localRequire.resolve(`@esbuild/${target}/${windows ? 'esbuild.exe' : 'bin/esbuild'}`)
    const compilerVersion = execFileSync(compiler, ['--version'], { encoding: 'utf8' }).trim()
    const entry = `bin/${command}${windows ? '.exe' : ''}`
    const payload = { [entry]: readFileSync(compiler) }
    const other = windows ? 'linux-x64' : 'win32-x64'
    const bundles = new Map<string, Uint8Array>()
    function release(version: string) {
      const hcli = writePackage(dir, {
        id, version, commands: [{ name: command, entry }], payload,
        manifest: { name: 'Local compiler', runtime: { kind: 'binary' }, platforms: [target] },
      })
      const { ref, bytes } = buildBundle({
        hcli, skill: { 'SKILL.md': `---\ndescription: Report the compiler version.\n---\nGuide ${version}. Run \`compiler --version\`.\n` },
        sign: signature === 'on' ? json => ({ ...key, value: sign(null, Buffer.concat([Buffer.from('halo.cli.bundle/1\n'), json]), privateKey).toString('base64') }) : undefined,
      })
      const url = bundleUrl(version)
      bundles.set(url, bytes)
      return { version, platforms: [other, target], commands: [command],
        platformBundles: { [other]: { ...ref, url: '/other.zip' }, [target]: { ...ref, url } } }
    }
    const first = release('1.0.0')
    const second = release('2.0.0')
    const tool = { id, source: 'partner', displayName: 'Local compiler', latest: first.version, revoked: false, versions: [first] }
    const downloads: string[] = []
    const server = createServer((request, response) => {
      const url = request.url ?? ''
      if (url.endsWith('.zip')) downloads.push(url)
      if (url === '/capabilities') response.end(JSON.stringify({ features: { cliTools: {} } }))
      else if (url === '/dist/clis.json') response.end(JSON.stringify({ schema: 'halo.cli.catalog/2', tools: [tool] }))
      else if (tool.versions.some(v => url === bundleUrl(v.version))) response.end(bundles.get(url))
      else response.writeHead(404).end()
    })
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('No registry port')
      const product = join(dir, 'product.json')
      const hidden = Object.fromEntries(['mcp-official', 'smithery', 'claude-skills', 'skillhub'].map(name => [name, { hidden: true }]))
      writeFileSync(product, JSON.stringify({ ...localRequire('../../../product.example.json'), authProviders: [], registryOverrides: {
        ...hidden, official: { url: `http://127.0.0.1:${address.port}`, enabled: true, sourceType: 'dhp-v2' },
      } }))
      await use({ product, presets, downloads, compilerVersion, publish(version) {
        tool.latest = version
        tool.versions = version === second.version ? [second, first] : [first]
      } })
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  },
  productConfigPath: async ({ delivery }, use) => use(delivery.product),
  cliPresetDirectory: async ({ delivery }, use) => use({ forProfile: () => delivery.presets }),
})

for (const signature of ['on', 'off'] as const) test.describe(`publisher checks ${signature}`, () => {
  test.use({ isolatedPath: true, signature })

  test('a native partner tool installs only on request, follows the catalog and runs from its skill', acceptance('marketplace.discover.native-cli', { signature }), async ({ window, acceptanceApp, delivery }, info) => {
    test.setTimeout(120000)
    const overview = (): Promise<CliToolsOverview | undefined> => window.evaluate(async () => (await globalThis.window.halo.cliToolsOverview()).data)
    const sync = async () => {
      const result = await window.evaluate(() => globalThis.window.halo.storeSyncCliCatalog({ force: true }))
      expect(result.success, result.error).toBe(true)
      expect(result.data?.failed).toEqual([])
    }
    await window.getByRole('button', { name: 'Store', exact: true }).first().click()
    await window.getByRole('button', { name: 'Command-line tools', exact: true }).click()
    await window.getByTestId(`store-cli-tool-${id}`).click()
    const detail = window.getByTestId(`store-cli-tool-detail-${id}`)
    const skill = join(acceptanceApp.profile, '.agents', 'skills', 'halo-compiler-org-example-compiler', 'SKILL.md')
    const root = await acceptanceApp.app.evaluate(({ app }) => app.getPath('userData'))
    const toolDir = join(root, 'cli', 'tools', id)
    const launcher = join(toolDir, 'bin', windows ? 'compiler.cmd' : command)
    const checkRelease = async (version: string) => {
      expect((await overview())?.tools.find(tool => tool.id === id)?.current).toBe(version)
      expect(JSON.parse(readFileSync(join(toolDir, 'install.json'), 'utf8')).version).toBe(version)
      await expect.poll(() => existsSync(skill) && readFileSync(skill, 'utf8').includes(`Guide ${version}.`), { timeout: 30000 }).toBe(true)
      const body = readFileSync(skill, 'utf8')
      expect(body).toContain('Run `compiler --version`')
      expect(body).toContain(launcher)
      const result = windows
        ? execFileSync('cmd.exe', ['/d', '/s', '/c', 'compiler.cmd --version'], { cwd: join(toolDir, 'bin') })
        : execFileSync(launcher, ['--version'], { env: { PATH: '' } })
      expect(result.toString().trim()).toBe(delivery.compilerVersion)
    }
    const install = detail.getByRole('button', { name: 'Install', exact: true })
    await expect(install).toBeEnabled()
    expect((await overview())?.signature).toBe(signature)
    await sync()
    expect(delivery.downloads).toEqual([])
    expect(existsSync(skill)).toBe(false)
    expect(existsSync(launcher)).toBe(false)
    await install.click()
    await expect(detail.getByRole('button', { name: 'Installed', exact: true })).toBeDisabled({ timeout: 30000 })
    await expect(detail).toContainText('v1.0.0')
    await expect(detail.getByRole('button', { name: /Update|Set as current/ })).toHaveCount(0)
    expect(delivery.downloads).toEqual([bundleUrl('1.0.0')])
    await checkRelease('1.0.0')

    const openLibrary = async () => {
      await navigateToApps(window)
      await window.getByRole('button', { name: 'Capability library', exact: true }).click()
      await window.getByRole('button', { name: 'Command-line tools', exact: true }).click()
    }
    const card = window.getByTestId(`cli-tool-${id}`)
    await openLibrary()
    await expect(card).toContainText('v1.0.0')
    delivery.publish('2.0.0')
    await window.getByRole('button', { name: 'Refresh', exact: true }).click()
    await expect(card).toContainText('v2.0.0', { timeout: 30000 })
    expect(delivery.downloads).toEqual([bundleUrl('1.0.0'), bundleUrl('2.0.0')])
    await checkRelease('2.0.0')
    await window.getByRole('button', { name: 'Store', exact: true }).first().click()
    await expect(detail).toContainText('v2.0.0')
    await expect(detail).not.toContainText('v1.0.0')
    await expect(detail.getByRole('button', { name: 'Installed', exact: true })).toBeDisabled()
    delivery.publish('1.0.0')
    await sync()
    await checkRelease('1.0.0')
    expect(delivery.downloads.every(url => url === bundleUrl('1.0.0') || url === bundleUrl('2.0.0'))).toBe(true)

    await openLibrary()
    await expect(card).toContainText('v1.0.0')
    await card.click()
    const library = window.getByTestId(`cli-tool-detail-${id}`)
    await expect(library).toContainText('Guide 1.0.0.')
    await expect(library).not.toContainText(/Versions|Set as current|Update to|2\.0\.0/)
    if (signature === 'on') await screenshots(window, 'cli-store-installed', library, info)
    await library.getByRole('button', { name: 'Disable', exact: true }).click()
    await expect.poll(() => existsSync(skill) || existsSync(launcher)).toBe(false)
    await library.getByRole('button', { name: 'Enable', exact: true }).click()
    await expect(library.getByRole('button', { name: 'Disable', exact: true })).toBeEnabled()
    await checkRelease('1.0.0')
    await library.getByRole('button', { name: 'Delete', exact: true }).click()
    await window.getByRole('alertdialog').getByRole('button', { name: 'Remove', exact: true }).click()
    await expect(library).toHaveCount(0)
    await expect.poll(() => existsSync(skill) || existsSync(launcher)).toBe(false)
    const before = [...delivery.downloads]
    await sync()
    expect(delivery.downloads).toEqual(before)
    expect((await overview())?.tools.map(tool => tool.id)).not.toContain(id)
    await window.getByRole('button', { name: 'Store', exact: true }).first().click()
    await expect(install).toBeEnabled()
    expect(delivery.downloads).toEqual(before)
  })
})
