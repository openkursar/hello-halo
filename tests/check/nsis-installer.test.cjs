'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { gunzipSync, inflateRawSync } = require('node:zlib')
const { build: { nsis } } = require('../../package.json')

const root = path.resolve(__dirname, '../..')
const templates = path.join(path.dirname(require.resolve('app-builder-lib/package.json')), 'templates/nsis')
const readTemplate = file => fs.readFileSync(path.join(templates, file), 'utf8')

// An unavailable rename resumes this loop with an already extracted package.
// A new builder must not silently change its source directory or retry state.
test('the NSIS copy fallback can still resume after extraction', () => {
  const section = readTemplate('installSection.nsh')
  assert.match(section, /!include installer\.nsh[\s\S]+!insertmacro CHECK_APP_RUNNING[\s\S]+!insertmacro uninstallOldVersion SHELL_CONTEXT[\s\S]+SetOutPath \$INSTDIR[\s\S]+!insertmacro installApplicationFiles/)
  const extract = readTemplate('include/extractAppPackage.nsh').replace(/#.*$/gm, '').replace(/\s+/g, ' ')
  assert.ok(extract.includes('!insertmacro decompress !insertmacro custom_files_post_decompression'))
  assert.ok(extract.includes('StrCpy $R1 0 LoopExtract7za: IntOp $R1 $R1 + 1 CopyFiles /SILENT "$PLUGINSDIR\\7z-out\\*" $OUTDIR IfErrors 0 DoneExtract7za'))
})

// Opt in on a packaging host with electron-builder's NSIS, plugins and 7-Zip.
// This compiles both installer passes but never executes the resulting setup.
test('a small prepackaged app builds a differential Windows installer', {
  skip: process.env.HALO_CHECK_NSIS !== '1' && 'set HALO_CHECK_NSIS=1 to run the NSIS toolchain',
}, async t => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'halo-nsis-'))
  const cache = process.env.NODE_COMPILE_CACHE
  process.env.NODE_COMPILE_CACHE = path.join(projectDir, 'node-compile-cache')
  t.after(() => {
    if (cache === undefined) delete process.env.NODE_COMPILE_CACHE
    else process.env.NODE_COMPILE_CACHE = cache
    fs.rmSync(projectDir, { recursive: true, force: true })
  })
  const { Arch, Platform, build } = require('electron-builder')
  const prepackaged = path.join(projectDir, 'win-unpacked')
  fs.mkdirSync(path.join(prepackaged, 'resources'), { recursive: true })
  fs.writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify({
    name: 'installer-fixture', version: '1.0.0', description: 'Installer fixture', author: 'Fixture',
  }))
  fs.writeFileSync(path.join(prepackaged, 'Installer Fixture.exe'), 'fixture')
  fs.writeFileSync(path.join(prepackaged, 'resources/app.asar'), 'fixture')
  const artifacts = await build({
    projectDir, prepackaged, publish: 'never', targets: Platform.WINDOWS.createTarget('nsis', Arch.x64),
    config: {
      appId: 'org.example.installer-fixture', productName: 'Installer Fixture',
      electronVersion: require('electron/package.json').version,
      directories: { buildResources: path.join(root, 'resources') },
      win: { signExecutable: false, icon: path.join(root, 'resources/icon.ico') },
      nsis: { ...nsis, include: path.join(root, nsis.include) },
    },
  })
  const setup = artifacts.find(file => file.endsWith('.exe'))
  assert.ok(setup, 'installer missing')
  // Inspect the actual NSIS string table: compiling successfully with only the
  // stock macro would otherwise pass, even if the fast path were never linked.
  const exe = fs.readFileSync(setup)
  const signature = exe.indexOf(Buffer.from('efbeadde4e756c6c736f6674496e7374', 'hex'))
  assert.notEqual(signature, -1, 'NSIS first header missing')
  const size = exe.readUInt32LE(signature + 24)
  const data = exe.subarray(signature + 28, signature + 28 + (size & 0x7fffffff))
  const header = size & 0x80000000 ? inflateRawSync(data) : data
  assert.ok(header.includes('MoveFileExW', 'utf16le'), 'fresh installation move missing')
  assert.ok(header.includes('Standard extraction', 'utf16le'), 'upgrade fallback missing')
  const blockmap = JSON.parse(gunzipSync(fs.readFileSync(`${setup}.blockmap`)))
  const bytes = blockmap.files.flatMap(file => file.sizes).reduce((sum, size) => sum + size, 0)
  assert.equal(bytes, fs.statSync(setup).size)
})
