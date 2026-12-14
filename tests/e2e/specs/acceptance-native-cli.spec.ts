import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, sign } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { acceptance, expect, test as base } from '../fixtures/acceptance-app'
import { buildBundle, writePackage } from '../../unit/services/cli-tools/helpers'

const target = `${process.platform}-${process.arch}`
const windows = process.platform === 'win32'
const id = 'org.example.compiler'
const command = 'compiler'
const url = `/dist/clis/${id}/1.0.0/bundles/${target}/1.zip`
const localRequire = createRequire(import.meta.url)

const test = base.extend<{ delivery: { product: string; presets: string; downloads: string[]; version: string } }>({
  delivery: async ({}, use, info) => {
    const dir = info.outputPath('distribution')
    const presets = join(dir, 'presets')
    mkdirSync(presets, { recursive: true })
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const key = { keyId: 'local', alg: 'ed25519' }
    writeFileSync(join(presets, 'native-trusted-keys.json'), JSON.stringify({
      schema: 'halo.cli.trust/1', keys: [{ ...key, publicKey: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64') }],
    }))
    // Use the repository's existing native compiler, never a host command or a network download.
    const compiler = localRequire.resolve(`@esbuild/${target}/${windows ? 'esbuild.exe' : 'bin/esbuild'}`)
    const version = execFileSync(compiler, ['--version'], { encoding: 'utf8' }).trim()
    const entry = `bin/${command}${windows ? '.exe' : ''}`
    const hcli = writePackage(dir, {
      id, commands: [{ name: command, entry }], payload: { [entry]: readFileSync(compiler) },
      manifest: { runtime: { kind: 'binary' }, platforms: [target] },
    })
    const { ref, bytes } = buildBundle({
      hcli, skill: { 'SKILL.md': '---\ndescription: Report the compiler version.\n---\nRun `compiler --version`.\n' },
      sign: json => ({ ...key, value: sign(null, Buffer.concat([Buffer.from('halo.cli.bundle/1\n'), json]), privateKey).toString('base64') }),
    })
    const other = windows ? 'linux-x64' : 'win32-x64'
    const catalog = { schema: 'halo.cli.catalog/2', tools: [{
      id, source: 'partner', displayName: 'Local compiler', latest: ref.version, revoked: false,
      versions: [{ version: ref.version, platforms: [other, target], commands: [command],
        platformBundles: { [other]: { ...ref, url: '/other.zip' }, [target]: { ...ref, url } } }],
    }] }
    const downloads: string[] = []
    const server = createServer((request, response) => {
      if (request.url?.endsWith('.zip')) downloads.push(request.url)
      if (request.url === '/capabilities') response.end(JSON.stringify({ features: { cliTools: {} } }))
      else if (request.url === '/dist/clis.json') response.end(JSON.stringify(catalog))
      else if (request.url === url) response.end(bytes)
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
      await use({ product, presets, downloads, version })
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  },
  productConfigPath: async ({ delivery }, use) => use(delivery.product),
  cliPresetDirectory: async ({ delivery }, use) => use({ forProfile: () => delivery.presets }),
})

test.use({ isolatedPath: true })

test('a native partner tool installs only on request and runs from its skill', acceptance('marketplace.discover.native-cli'), async ({ window, acceptanceApp, delivery }) => {
  test.setTimeout(120000)
  await window.getByRole('button', { name: 'Store', exact: true }).first().click()
  await window.getByRole('button', { name: 'Command-line tools', exact: true }).click()
  await window.getByTestId(`store-cli-tool-${id}`).click()
  const detail = window.getByTestId(`store-cli-tool-detail-${id}`)
  const skill = join(acceptanceApp.profile, '.agents', 'skills', 'halo-compiler-org-example-compiler', 'SKILL.md')
  const install = detail.getByRole('button', { name: 'Install', exact: true })
  await expect(install).toBeEnabled()
  expect(delivery.downloads).toEqual([])
  expect(existsSync(skill)).toBe(false)
  await install.click()
  await expect(detail.getByRole('button', { name: 'Installed', exact: true })).toBeVisible({ timeout: 30000 })
  await expect(detail).toContainText('v1.0.0')
  await expect.poll(() => existsSync(skill)).toBe(true)
  expect(delivery.downloads).toEqual([url])
  const body = readFileSync(skill, 'utf8')
  expect(body).toContain('Run `compiler --version`')
  const root = await acceptanceApp.app.evaluate(({ app }) => app.getPath('userData'))
  const launcher = join(root, 'cli', 'tools', id, 'bin', windows ? 'compiler.cmd' : command)
  expect(body).toContain(launcher)
  const result = windows
    ? execFileSync('cmd.exe', ['/d', '/s', '/c', 'compiler.cmd --version'], { cwd: join(root, 'cli', 'tools', id, 'bin') })
    : execFileSync(launcher, ['--version'], { env: { PATH: '' } })
  expect(result.toString().trim()).toBe(delivery.version)
})
