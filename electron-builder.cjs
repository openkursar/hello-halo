'use strict'

/**
 * electron-builder config for every product built from this repo.
 *
 * Product identity — name, appId, update feed — is read from product.json and
 * from nowhere else, so a variant can never be half-applied: an artifact whose
 * brand says one product while its update feed points at another is not
 * expressible. product.json is a build input materialized from the active
 * variant by scripts/product-source.mjs, hence git-ignored; a vanilla checkout
 * has no variant and falls back to the committed product.example.json.
 *
 * package.json#build carries only the packaging mechanism shared by all
 * products (files, targets, icons, nsis, hooks) and declares no identity.
 *
 * Vendor overlays (electron-builder.<vendor>.cjs) spread this config and add
 * vendor-specific packaging on top; they must not restate identity.
 */

const fs = require('node:fs')
const path = require('node:path')
const { runtimeAsarUnpackGlob } = require('./runtimes/dsh/manifest.cjs')
const { createStagedArtifactsHook } = require('./scripts/release/staged-artifacts.cjs')
const { validateExperimentalProduct } = require('./scripts/lib/experimental-product.cjs')

const ROOT = __dirname
const PRODUCT_FILE = path.join(ROOT, 'product.json')
const DEFAULT_PRODUCT_FILE = path.join(ROOT, 'product.example.json')

function loadBaseConfig() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'))
  if (!pkg.build) throw new Error('[electron-builder] package.json has no "build" section')
  return pkg.build
}

function loadProduct() {
  const file = fs.existsSync(PRODUCT_FILE) ? PRODUCT_FILE : DEFAULT_PRODUCT_FILE
  const name = path.basename(file)
  let content
  try {
    content = JSON.parse(fs.readFileSync(file, 'utf-8'))
  } catch (err) {
    throw new Error(`[electron-builder] ${name} is not valid JSON: ${err.message}`)
  }
  return { name, content }
}

const product = loadProduct()
const experimental = product.content.appId === 'com.halo.experimental'
if (experimental) validateExperimentalProduct(product.content)

function field(key) {
  const value = product.content[key]
  if (value == null || value === '' || (typeof value === 'string' && !value.trim())) {
    throw new Error(
      `[electron-builder] ${product.name} has no "${key}". Product identity is ` +
        'read from this file only — add the field and rebuild.'
    )
  }
  return typeof value === 'string' ? value.trim() : value
}

/**
 * Update feed for the packaged app, derived from the same `updateConfig` the
 * runtime updater reads, so `resources/app-update.yml` and the runtime feed URL
 * cannot point at different servers.
 *
 * This must stay a real publish target. `publish: null` also expresses "do not
 * upload", but uploading is controlled by the `--publish` CLI flag, whereas the
 * config decides whether electron-builder writes `app-update.yml` at all.
 * Nulling it shipped builds that could detect an update and then fail to
 * download it with ENOENT.
 */
function resolvePublish() {
  const update = field('updateConfig')
  if (update.provider === 'disabled') return null

  if (update.provider === 'generic') {
    if (!update.url) {
      throw new Error(
        `[electron-builder] ${product.name} updateConfig.provider is "generic" but ` +
          'updateConfig.url is empty — auto-update would ship broken.'
      )
    }
    return { provider: 'generic', url: update.url }
  }

  if (update.provider === 'github') {
    if (!update.owner || !update.repo) {
      throw new Error(
        `[electron-builder] ${product.name} updateConfig.provider is "github" but ` +
          'updateConfig.owner/repo are incomplete — auto-update would ship broken.'
      )
    }
    // electron-builder publishes drafts unless told otherwise; releases from
    // this repo are public the moment they are uploaded.
    return { provider: 'github', owner: update.owner, repo: update.repo, releaseType: 'release' }
  }

  throw new Error(
    `[electron-builder] ${product.name} has unknown updateConfig.provider ` +
      `"${update.provider}" — expected "github", "generic", or "disabled".`
  )
}

/**
 * Files that must ship for the packaged app to behave like dev.
 *
 * Dev loads every non-builtin auth provider listed in product.json via dynamic
 * import from its `path`. In a packaged build the same import resolves inside
 * app.asar, so each declared provider file must be added to the packaging file
 * list — deriving it here from the same product.json keeps "what dev loads" and
 * "what the package contains" a single source of truth. A variant that forgets
 * this wiring would otherwise build fine and fail only at login time with
 * "Unknown provider type".
 */
function resolveProviderFiles() {
  const providers = product.content.authProviders ?? []
  return providers
    .filter((p) => p.enabled !== false && typeof p.path === 'string' && p.path.trim())
    .map((p) => p.path.trim().replace(/^\.\//, ''))
}

/**
 * asarUnpack, static entries plus the dsh runtime bundle.
 *
 * The bundle is unpacked for the same reason as the native binaries listed in
 * package.json#build: the dsh engine is a plain Node child process, and a plain
 * Node process cannot read inside an asar archive. It is added here rather than
 * there because it is a build product — a vanilla checkout has no
 * resources/dsh-runtime until runtimes/dsh/build.mjs has run.
 */
function resolveAsarUnpack(base) {
  return [...new Set([...(base.asarUnpack || []), runtimeAsarUnpackGlob(),
    'node_modules/@hello-halo/agent-sdk/dist/native/*.node',
    'node_modules/@hello-halo/agent-sdk/dist/worker/entry.js*', 'out/main/worker/halo-setup.cjs'])]
}

function resolveCliSupportFiles() {
  const { forbiddenPath, isSourceMapFile } = require('./scripts/lib/distribution-policy.cjs')
  const files = product.content.cliTools?.supportFiles
  if (files === undefined) return []
  if (!Array.isArray(files) || files.length > 32) {
    console.warn('[electron-builder] CLI support file list ignored', { field: 'cliTools.supportFiles' })
    return []
  }
  const root = fs.realpathSync(ROOT)
  return [...new Set(files.flatMap((entry, index) => {
    const source = entry?.source
    try {
      if (typeof source !== 'string' || source.length > 512 || forbiddenPath(source)) throw new Error()
      const segments = source.split('/')
      let file = root
      for (const [part, segment] of segments.entries()) {
        if (!segment || /[\x00-\x1f<>:"|?*\\\[\]{}!]/.test(segment) || /[. ]$/.test(segment) ||
            /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(segment)) throw new Error()
        file = path.join(file, segment)
        const stat = fs.lstatSync(file)
        if (part < segments.length - 1 ? !stat.isDirectory() : !stat.isFile() || stat.size > 1024 * 1024) throw new Error()
      }
      if (path.relative(root, fs.realpathSync(file)).split(path.sep).join('/') !== source || isSourceMapFile(file)) throw new Error()
      return [source]
    } catch {
      console.warn('[electron-builder] CLI support source ignored', { field: `cliTools.supportFiles[${index}].source` })
      return []
    }
  }))]
}

const base = loadBaseConfig()
const cliSupportFiles = resolveCliSupportFiles()
const declaredResourceDirectories = product.content.trayIconDir ? [product.content.trayIconDir.replace(/^\.\//, '').replace(/\/$/, '')] : []

// Staging copies the production dependency tree, so it runs only when a packager
// reads the app directory, not when a script loads this file for product fields.
let distributionStage
function distributionDirectory() {
  if (!distributionStage) {
    const { prepareDistributionStaging } = require('./scripts/lib/distribution-staging.cjs')
    const stage = prepareDistributionStaging(ROOT, [...resolveProviderFiles(), ...cliSupportFiles], declaredResourceDirectories)
    process.once('exit', () => fs.rmSync(stage, { recursive: true, force: true }))
    distributionStage = stage
  }
  return distributionStage
}

module.exports = {
  ...base,
  get directories() {
    const value = { ...base.directories, app: distributionDirectory() }
    Object.defineProperty(this, 'directories', { value, writable: true, enumerable: true, configurable: true })
    return value
  },
  asarUnpack: [...resolveAsarUnpack(base), ...cliSupportFiles],
  productName: field('name'),
  protocols: [{ name: field('name'), schemes: [product.content.deepLinkScheme || 'halo'] }],
  ...(experimental ? { extraMetadata: { version: field('version') } } : {}),
  appId: field('appId'),
  publish: resolvePublish(),
  files: [...(base.files ?? []), ...resolveProviderFiles(), ...cliSupportFiles, ...declaredResourceDirectories.map(dir => `${dir}/**/*`)],
  afterAllArtifactBuild: createStagedArtifactsHook(product.content)
}
