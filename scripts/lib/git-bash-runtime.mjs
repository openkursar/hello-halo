import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { version, archiveSha256 } = require('../../resources/portable-git.json')
const filename = `PortableGit-${version}-64-bit.7z.exe`

// Git for Windows publishes the SFX digest. Pin the selected tree to that
// release too, so changing the archive invalidates a previously verified cache.
const runtimeSha256 = 'a2771074a9d92b22e3461ccae9cdeb22402e61d59d46a5a4c3e0d0e141a8bd89'
const sources = [
  'https://registry.npmmirror.com/-/binary/git-for-windows',
  'https://mirrors.huaweicloud.com/git-for-windows',
  'https://github.com/git-for-windows/git/releases/download',
]

// The login profile runs *.post and bash_profile.sh even for noninteractive
// shells. Neither the installation nor the user's profile should be rewritten.
const excluded = [
  'README.portable', 'post-install.bat', 'etc/post-install', 'etc/profile.d/bash_profile.sh',
  'mingw64/bin/git-update-git-for-windows', 'mingw64/libexec/git-core/git-update',
  'cmd/git-gui.exe', 'cmd/gitk.exe', 'mingw64/bin/gitk', 'mingw64/share/git-gui',
  'mingw64/libexec/git-core/git-citool', 'mingw64/libexec/git-core/git-gui*',
  'mingw64/bin/tcl*', 'mingw64/bin/tk86.dll', 'mingw64/bin/wish*', 'mingw64/bin/sqlite3_analyzer.sh',
  'mingw64/lib/tcl*', 'mingw64/lib/tk*', 'mingw64/lib/reg1.3', 'mingw64/lib/thread2.8.8',
  'mingw64/libexec/git-core/tcl86.dll', 'mingw64/libexec/git-core/tk86.dll',
  'usr/share/gtk-doc', 'usr/share/makepkg-template', 'usr/lib/terminfo',
  'usr/lib/winpty.lib', 'mingw64/bin/edit_test*.exe', 'usr/bin/vimtutor',
  'mingw64/share/doc/gnutls', 'mingw64/share/doc/xz/examples', 'mingw64/share/doc/xz/api',
  // Credential Manager runs from mingw64/bin. Remove only its duplicate
  // assemblies; git-core also loads native libraries such as libcurl at runtime.
  ...[
    'Atlassian.*', 'Avalonia*', 'GitHub', 'GitLab', 'HarfBuzzSharp', 'MicroCom.*', 'Microsoft.*',
    'SkiaSharp', 'System.*', 'av_libglesv2', 'gcmcore', 'libHarfBuzzSharp', 'libSkiaSharp', 'msalruntime_x86',
  ].map(name => `mingw64/libexec/git-core/${name}.dll`),
]

// vi delegates to vim. Keep its startup files, Git and shell editing support,
// including diff highlighting for commit messages and interactive rebases.
function keepVimFile(relative) {
  const [directory, file] = relative.split('/')
  if (!file) return true
  if (['ftplugin', 'indent', 'syntax'].includes(directory)) {
    return /^(?:git\w*|diff|mail|bash|sh|text|conf|man|syncolor|synload|syntax|nosyntax|manual|2html)\.vim$/.test(file)
  }
  return ['autoload', 'colors', 'import', 'plugin', 'pack'].includes(directory)
}

function extractRuntime(sevenZip, archive, stage) {
  const output = path.join(stage, 'runtime')
  const args = ['-t7z', '-bd', '-sccUTF-8', archive]
  const vim = 'usr/share/vim/vim91/'
  const listing = execFileSync(sevenZip, ['l', '-ba', '-slt', ...args, path.normalize(`${vim}*`)], {
    encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
  })
  const omit = [...excluded]
  for (const [, raw] of listing.matchAll(/^Path = (.+)$/gm)) {
    const file = raw.replaceAll('\\', '/')
    if (file.startsWith(vim) && !keepVimFile(file.slice(vim.length))) omit.push(file)
  }
  const exclusions = path.join(stage, 'exclude.txt')
  fs.writeFileSync(exclusions, omit.map(file => path.normalize(file)).join('\n'))
  execFileSync(sevenZip, ['x', '-y', `-o${output}`, `-x@${exclusions}`, ...args], { stdio: 'pipe' })
  // electron-builder drops empty directories. These are the MSYS mount points
  // created by PortableGit; /tmp is mapped to the user's temp folder by fstab.
  for (const dir of ['dev/shm', 'dev/mqueue', 'tmp']) fs.writeFileSync(path.join(output, dir, '.keep'), '')
  return output
}

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

export function assertGitBashRuntime(directory) {
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Missing Git Bash runtime: ${directory}`)
  }
  const hash = createHash('sha256').update(`${version}\0${archiveSha256}\n`)
  let files = 0
  function visit(relative) {
    for (const child of fs.readdirSync(path.join(directory, relative)).sort()) {
      const name = path.posix.join(relative, child)
      const file = path.join(directory, name)
      const entry = fs.lstatSync(file)
      if (entry.isDirectory()) visit(name)
      else if (entry.isFile()) {
        hash.update(`${name}\0${sha256(file)}\n`)
        files++
      } else throw new Error(`Unexpected Git Bash runtime entry: ${name}`)
    }
  }
  visit('')
  const actual = hash.digest('hex')
  if (actual !== runtimeSha256) {
    throw new Error(`Git Bash ${version} runtime SHA-256 mismatch at ${directory} (${files} files, got ${actual})`)
  }
  return { version, files }
}

function ensureArchive(directory, download, log) {
  const archive = path.join(directory, filename)
  if (fs.existsSync(archive)) {
    if (sha256(archive) === archiveSha256) return archive
    log.warn(`Cached ${filename} failed SHA-256 verification, downloading a replacement`)
  }
  const stage = fs.mkdtempSync(path.join(directory, '.download-'))
  const temporary = path.join(stage, filename)
  try {
    for (const source of sources) {
      const url = `${source}/v${version}.windows.1/${filename}`
      log.info(`Downloading ${url}`)
      try {
        download(url, temporary)
        if (sha256(temporary) !== archiveSha256) throw new Error(`SHA-256 mismatch for ${filename}`)
      } catch (error) {
        log.warn(`Portable Git source ${source} failed: ${error.message}`)
        continue
      }
      fs.renameSync(temporary, archive)
      return archive
    }
    throw new Error(`No source supplied a verified ${filename}`)
  } finally {
    fs.rmSync(stage, { recursive: true, force: true })
  }
}

export async function prepareGitBashRuntime(directory, download, log) {
  fs.mkdirSync(directory, { recursive: true })
  const archive = ensureArchive(directory, download, log)
  const runtime = path.join(directory, 'runtime')
  if (fs.existsSync(runtime)) {
    try {
      const { files } = assertGitBashRuntime(runtime)
      log.success(`Reusing verified Git Bash ${version} runtime (${files} files)`)
      return
    } catch (error) {
      log.warn(`Rebuilding cached Git Bash: ${error.message}`)
    }
  }

  const builderRequire = createRequire(require.resolve('electron-builder'))
  const { getPath7za } = builderRequire('app-builder-lib/out/toolsets/7zip.js')
  const sevenZip = await getPath7za()
  const stage = fs.mkdtempSync(path.join(directory, '.extract-'))
  try {
    const extracted = extractRuntime(sevenZip, archive, stage)
    const { files } = assertGitBashRuntime(extracted)
    fs.rmSync(runtime, { recursive: true, force: true })
    fs.renameSync(extracted, runtime)
    log.success(`Prepared verified Git Bash ${version} runtime (${files} files)`)
  } finally {
    fs.rmSync(stage, { recursive: true, force: true })
  }
}
