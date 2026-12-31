#!/usr/bin/env node

// Keep one CommonJS entry per library on halo-node's NODE_PATH. Shipping the
// npm tree itself costs thousands of file creations on Windows.

import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync, execSync } from 'node:child_process'
import { createRequire, isBuiltin } from 'node:module'
import { fileURLToPath } from 'node:url'
import { tokenizer } from 'acorn'
import esbuild from 'esbuild'
import distributionPolicy from '../../scripts/lib/distribution-policy.cjs'
import pinnedBuildAsset from '../../scripts/lib/pinned-build-asset.cjs'

const require = createRequire(import.meta.url)
const STAGING_DIR = path.dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = path.resolve(STAGING_DIR, '..', '..')
const OUTPUT_DIR = path.join(PROJECT_ROOT, 'resources', 'office-runtime')
const OUTPUT_MODULES = path.join(OUTPUT_DIR, 'node_modules')
const STAMP_FILE = path.join(OUTPUT_DIR, '.stamp')
const NOTICES_FILE = path.join(OUTPUT_DIR, 'THIRD-PARTY-NOTICES.txt')
const SUPPLEMENT = fs.readFileSync(path.join(STAGING_DIR, 'supplemental-notices.txt'), 'utf8')
const FONTS_DIR = path.join(OUTPUT_DIR, 'fonts')
// Survives clean builds that wipe OUTPUT_DIR, so fonts download only once.
const FONT_CACHE_DIR = path.join(STAGING_DIR, '.font-cache')
const packages = require('./package.json').dependencies
const lock = require('./package-lock.json')

/**
 * Bundled fonts, pinned by release tag + sha256. Noto Sans SC ships so PDF
 * skills can embed CJK text via @pdf-lib/fontkit (SIL OFL 1.1 — its license
 * file must ship next to the font). Exposed to agent sessions through
 * HALO_OFFICE_FONTS_DIR (see services/office-runtime).
 */
const FONT_ASSETS = [
  {
    file: 'NotoSansSC-Regular.otf',
    url: 'https://raw.githubusercontent.com/notofonts/noto-cjk/Sans2.004/Sans/SubsetOTF/SC/NotoSansSC-Regular.otf',
    sha256: 'faa6c9df652116dde789d351359f3d7e5d2285a2b2a1f04a2d7244df706d5ea9',
  },
  {
    file: 'OFL-NotoSansSC.txt',
    url: 'https://raw.githubusercontent.com/notofonts/noto-cjk/Sans2.004/LICENSE',
    sha256: '6a73f9541c2de74158c0e7cf6b0a58ef774f5a780bf191f2d7ec9cc53efe2bf2',
  },
]

const log = (msg) => console.log(`[office-runtime] ${msg}`)

function buildHash() {
  return createHash('sha256').update(esbuild.version).update(SUPPLEMENT)
    .update(fs.readFileSync(path.join(STAGING_DIR, 'package.json')))
    .update(fs.readFileSync(path.join(STAGING_DIR, 'package-lock.json')))
    .update(fs.readFileSync(fileURLToPath(import.meta.url)))
    .update(fs.readFileSync(path.join(PROJECT_ROOT, 'scripts/lib/distribution-policy.cjs'))).digest('hex')
}

function isUpToDate() {
  return fs.existsSync(STAMP_FILE) && fs.readFileSync(STAMP_FILE, 'utf8').trim() === buildHash()
    && fs.existsSync(path.join(OUTPUT_DIR, 'manifest.json')) && fs.existsSync(NOTICES_FILE)
    && Object.keys(packages).every(name => fs.existsSync(path.join(OUTPUT_MODULES, name, 'index.cjs'))
      && fs.existsSync(path.join(OUTPUT_MODULES, name, 'package.json')))
}

function installStaging() {
  log('Installing locked packages (npm ci, scripts disabled)...')
  execSync('npm ci --omit=dev --ignore-scripts --no-audit --no-fund', {
    cwd: STAGING_DIR,
    stdio: 'inherit',
  })
}

function assertPureJs() {
  const files = fs.readdirSync(path.join(STAGING_DIR, 'node_modules'), { recursive: true })
  const native = files.filter(file => file.endsWith('.node') || path.basename(file) === 'binding.gyp')
  if (native.length) throw new Error(`Office runtime requires pure JS, found: ${native.join(', ')}`)
}

// esbuild preserves /*! and @license but some upstream bundles use ordinary
// block comments or consecutive // lines for entire third-party licenses.
function embeddedNotices(inputs) {
  const sections = []
  const marker = /copyright\s+(?!information)|\(c\)\s*\d{4}|\blicen[cs]e\b|permission is hereby|all rights reserved/i
  for (const input of Object.keys(inputs).sort()) {
    if (!/\.[cm]?js$/.test(input)) continue
    const source = fs.readFileSync(path.join(STAGING_DIR, input), 'utf8')
    if (!marker.test(source)) continue
    const comments = []
    const tokens = tokenizer(source, {
      ecmaVersion: 'latest',
      onComment(block, _text, start, end) {
        const previous = comments.at(-1)
        if (!block && previous && !previous.block && /^\r?\n[\t ]*$/.test(source.slice(previous.end, start))) {
          previous.end = end
        } else comments.push({ block, start, end })
      },
    })
    while (tokens.getToken().type.label !== 'eof') { /* collect comments */ }
    const notices = new Set(comments.map(({ start, end }) => source.slice(start, end)).filter(text => marker.test(text)))
    if (notices.size) sections.push([input, ...notices].join('\n\n'))
  }
  return sections
}

function writeNotices(inputs) {
  const sections = [SUPPLEMENT]
  for (const key of Object.keys(lock.packages)) {
    if (!key) continue
    const dir = path.join(STAGING_DIR, key)
    const { name, version, license, author } = require(path.join(dir, 'package.json'))
    const files = fs.readdirSync(dir, { recursive: true }).sort()
    const texts = files.filter(file => !file.startsWith(`node_modules${path.sep}`)
      && /^(licen[cs]e|notice|copying|copyright)/i.test(path.basename(file)))
      .map(file => fs.readFileSync(path.join(dir, file), 'utf8'))
    if (!texts.length) {
      // Some packages publish their license only as the final README section.
      const readme = files.find(file => /^readme\b/i.test(file))
      const section = readme && fs.readFileSync(path.join(dir, readme), 'utf8').match(/^#+\s*licen[cs]e\s*\n[\s\S]*/im)
      if (section) texts.push(section[0])
      if (!section?.[0].includes('Permission is hereby granted') && !SUPPLEMENT.includes(`${name}@${version}`)) {
        throw new Error(`Missing Office redistribution terms for ${name}@${version}`)
      }
      if (author) texts.unshift(author.name ?? author)
    }
    sections.push([`${name}@${version} ${license ?? ''}`.trim(), ...texts].join('\n'))
  }
  const embedded = embeddedNotices(inputs).join('\n\n')
  for (const attribution of ['Copyright (c) 2012 Niklas von Hertzen', 'Copyright 2013 Google Inc.', 'Copyright Joyent, Inc.']) {
    if (!embedded.includes(attribution)) throw new Error(`Missing embedded Office attribution: ${attribution}`)
  }
  fs.writeFileSync(NOTICES_FILE, [...sections, embedded].join('\n\n'))
}

async function bundleLibraries() {
  // Resolve as require(), not import: docx and others publish different entry points.
  const entries = Object.fromEntries(Object.keys(packages).map(name => [`${name}/index`, require.resolve(name)]))
  const { metafile } = await esbuild.build({
    absWorkingDir: STAGING_DIR,
    entryPoints: entries,
    outdir: OUTPUT_MODULES,
    outExtension: { '.js': '.cjs' },
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    minifyWhitespace: true,
    legalComments: 'inline',
    metafile: true,
  })
  for (const input of Object.keys(metafile.inputs)) {
    if (!/^node_modules[\\/]/.test(input)) throw new Error(`Office bundle used a dependency outside its lock: ${input}`)
  }
  for (const [file, output] of Object.entries(metafile.outputs)) {
    for (const dependency of output.imports) {
      if (!isBuiltin(dependency.path)) throw new Error(`${file} needs an unbundled dependency: ${dependency.path}`)
    }
  }
  for (const [name, version] of Object.entries(packages)) {
    const installed = require(path.join(STAGING_DIR, 'node_modules', name, 'package.json'))
    if (installed.version !== version) throw new Error(`Expected ${name}@${version}, installed ${installed.version}`)
    const metadata = { name, version, license: installed.license, main: 'index.cjs' }
    fs.writeFileSync(path.join(OUTPUT_MODULES, name, 'package.json'), JSON.stringify(metadata, null, 2))
  }
  return metafile.inputs
}

function smokeTest() {
  // Start beside the output, never beside the source dependencies. PDF.js loads lazily.
  const script = `
    const path = require('node:path')
    for (const name of ${JSON.stringify(Object.keys(packages))}) {
      if (require.resolve(name) !== path.resolve('node_modules', name, 'index.cjs')) {
        throw new Error('Office runtime resolved outside the bundle: ' + name)
      }
      require(name)
    }
    require('unpdf').getResolvedPDFJS().then(pdfjs => {
      if (typeof pdfjs.getDocument !== 'function') throw new Error('Missing PDF.js parser')
    })
  `
  execFileSync(process.execPath, ['--unhandled-rejections=strict', '-e', script], { cwd: OUTPUT_DIR, stdio: 'inherit' })
  log(`Smoke test passed: ${Object.keys(packages).join(', ')}`)
}

/**
 * Download each pinned font unless it is already present with the right hash.
 * Independent of the npm lockfile stamp, so it runs on every invocation and
 * heals a deleted or corrupted fonts dir. Failures only warn: fonts are
 * optional for development, and packaging (scripts/beforePack.cjs) refuses to
 * ship without them.
 */
function ensureFonts() {
  fs.mkdirSync(FONTS_DIR, { recursive: true })
  for (const { file, url, sha256 } of FONT_ASSETS) {
    try {
      pinnedBuildAsset.materializePinnedAsset({ destination: path.join(FONTS_DIR, file), cacheDirectory: FONT_CACHE_DIR, sha256, url })
    } catch (error) {
      log(`WARNING: skipped ${file} (${error?.message ?? error}). CJK text in generated PDFs will fall back; packaging requires it.`)
    }
  }
}

async function main() {
  ensureFonts()
  if (!process.argv.includes('--force') && isUpToDate()) {
    log('Up to date — skipping. Use --force to rebuild.')
    return
  }

  installStaging()
  assertPureJs()
  fs.rmSync(STAMP_FILE, { force: true })
  fs.rmSync(OUTPUT_MODULES, { recursive: true, force: true })
  const inputs = await bundleLibraries()
  writeNotices(inputs)
  distributionPolicy.sanitizeStaging(OUTPUT_MODULES)
  const { files } = distributionPolicy.assertTree(OUTPUT_MODULES)
  smokeTest()

  const fonts = FONT_ASSETS.map(asset => asset.file)
  fs.writeFileSync(
    path.join(OUTPUT_DIR, 'manifest.json'),
    JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), packages, fonts }, null, 2)
  )
  fs.writeFileSync(STAMP_FILE, buildHash())
  log(`Done: ${files} module files in ${OUTPUT_MODULES}`)
}

await main()
