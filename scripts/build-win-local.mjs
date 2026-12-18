import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { buildHaloSdk } from './lib/halo-sdk-build.cjs'
import { currentVariant, PRODUCT_JSON, PROJECT_ROOT, syncProductJson } from './product-source.mjs'

const readJson = file => JSON.parse(readFileSync(file, 'utf8'))

function resolvePackaging(source, product) {
  const variant = source && realpathSync(source)
  const directory = variant && dirname(variant)
  const location = directory && relative(join(realpathSync(PROJECT_ROOT), 'halo-local'), directory)
  const isLocalVariant = typeof location === 'string' && location !== '..' &&
    !location.startsWith(`..${sep}`) && !isAbsolute(location)
  const descriptor = isLocalVariant && join(directory, 'build.local.json')
  if (!descriptor || !existsSync(descriptor)) {
    if (product.enterpriseIdentity?.provider) {
      throw new Error('The selected product enables organization sign-in but has no local packaging descriptor. Run npm run product to select an enterprise variant, or use its build workflow.')
    }
    return { config: join(PROJECT_ROOT, 'electron-builder.cjs') }
  }
  if (dirname(realpathSync(descriptor)) !== directory) throw new Error('The local packaging descriptor must stay inside its product directory.')

  const { electronBuilder, prepare } = readJson(descriptor)
  if (typeof electronBuilder !== 'string' || !/^[\w.-]+\.cjs$/.test(electronBuilder) ||
      (prepare !== undefined && (typeof prepare !== 'string' || !/^[\w:-]+$/.test(prepare)))) {
    throw new Error(`Invalid local packaging descriptor: ${relative(PROJECT_ROOT, descriptor)}`)
  }
  const config = join(directory, electronBuilder)
  if (!existsSync(config)) throw new Error(`Packaging configuration not found: ${relative(PROJECT_ROOT, config)}`)
  if (dirname(realpathSync(config)) !== directory) throw new Error('The packaging configuration must stay inside its product directory.')
  if (prepare !== undefined) {
    const manifest = join(directory, 'package.json')
    const label = relative(PROJECT_ROOT, manifest)
    if (!existsSync(manifest) || dirname(realpathSync(manifest)) !== directory) {
      throw new Error(`The selected product's prepare script requires its own ${label}.`)
    }
    const { scripts } = readJson(manifest)
    if (!scripts || !Object.hasOwn(scripts, prepare) || typeof scripts[prepare] !== 'string' || !scripts[prepare].trim()) {
      throw new Error(`Prepare script "${prepare}" must be declared in ${label}.`)
    }
  }
  return { config, directory, prepare }
}

try {
  if (process.argv.length > 3 || (process.argv[2] && process.argv[2] !== '--x64')) {
    throw new Error('Usage: npm run build:win -- [--x64]')
  }
  const npm = process.env.npm_execpath
  if (!npm) throw new Error('Run this build with npm run build:win.')
  const selected = await syncProductJson({ requireConfiguredSource: true })
  const example = join(PROJECT_ROOT, 'product.example.json')
  const source = selected ? selected.source ?? currentVariant()?.path : example
  const product = readJson(selected ? PRODUCT_JSON : example)
  const packaging = resolvePackaging(source, product)
  const env = { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' }
  if (source) env.HALO_PRODUCT_SOURCE = source
  for (const key of ['CSC_LINK', 'CSC_KEY_PASSWORD', 'WIN_CSC_LINK', 'WIN_CSC_KEY_PASSWORD', 'HALO_UPDATE_SIGNING_KEY']) delete env[key]
  const runNode = (entry, args = [], cwd = PROJECT_ROOT) => execFileSync(process.execPath, [entry, ...args], { cwd, env, stdio: 'inherit' })
  const runNpm = (script, cwd = PROJECT_ROOT) => runNode(npm, ['--prefix', cwd, 'run', script], cwd)

  console.log(`[build:win] ${selected?.active ?? 'product.example.json'} → ${relative(PROJECT_ROOT, packaging.config)} (local, no signing or publishing)`)
  if (packaging.prepare) runNpm(packaging.prepare, packaging.directory)
  buildHaloSdk(PROJECT_ROOT, { env, targets: ['win32-x64'] })
  runNpm('bump-rc')
  runNode('scripts/prepare-binaries.mjs', ['--platform', 'win'])
  const update = product.updateConfig
  if (update?.windowsMode === 'staged' && update.manifestPublicKey?.trim()) runNode('scripts/build-update-helper.mjs')
  runNpm('build')
  runNode('scripts/package-win-local.cjs', [packaging.config])
} catch (error) {
  console.error(`[build:win] ${error.message}`)
  process.exitCode = 1
}
