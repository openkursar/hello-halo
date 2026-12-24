import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { assertGitBashRuntime, prepareGitBashRuntime } from '../../scripts/lib/git-bash-runtime.mjs'

const require = createRequire(import.meta.url)
const project = path.resolve(import.meta.dirname, '../..')

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'halo git bash '))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

test('an invalid mirror cannot replace the archive cache or reach extraction', async t => {
  const root = fixture(t)
  const { version } = require('../../resources/portable-git.json')
  const filename = `PortableGit-${version}-64-bit.7z.exe`
  const cache = path.join(root, filename)
  fs.writeFileSync(cache, 'incomplete')
  const log = { info() {}, warn() {}, success() {} }
  const download = (_url, target) => fs.writeFileSync(target, 'MZ invalid download')
  await assert.rejects(prepareGitBashRuntime(root, download, log), /No source supplied a verified/)
  assert.deepEqual(fs.readdirSync(root), [filename])
  assert.equal(fs.readFileSync(cache, 'utf8'), 'incomplete')
})

test('Windows packaging copies a ready-to-run Git Bash, not the SFX or setup scripts', async t => {
  const { getFileMatchers, copyFiles } = require('app-builder-lib/out/fileMatcher')
  const extraResources = require('../../package.json').build.win.extraResources.filter(item => item.to === 'git-bash')
  const root = fixture(t)
  const matchers = getFileMatchers({ extraResources }, 'extraResources', root, {
    defaultSrc: project, globalOutDir: root, macroExpander: value => value, customBuildOptions: {},
  })
  await copyFiles(matchers)
  const runtime = path.join(root, 'git-bash')
  assertGitBashRuntime(runtime)
  for (const file of [
    'bin/bash.exe', 'bin/sh.exe', 'bin/git.exe', 'cmd/git.exe', 'usr/bin/msys-2.0.dll',
    'usr/bin/sh.exe', 'usr/bin/ps.exe', 'usr/bin/cygpath.exe', 'usr/bin/ssh.exe', 'usr/bin/ssh-agent.exe',
    'usr/bin/perl.exe', 'usr/share/perl5/core_perl/unicore/UCD.pl', 'mingw64/share/perl5/Git.pm',
    'usr/bin/vi', 'usr/bin/vim.exe', 'usr/share/vim/vim91/defaults.vim', 'usr/share/vim/vim91/syntax/gitcommit.vim',
    'mingw64/bin/git.exe', 'mingw64/libexec/git-core/git-remote-https.exe', 'mingw64/libexec/git-core/libcurl-4.dll',
    'mingw64/etc/ssl/certs/ca-bundle.crt', 'mingw64/bin/git-lfs.exe', 'mingw64/bin/git-askpass.exe',
    'mingw64/bin/git-credential-helper-selector.exe', 'mingw64/bin/git-credential-manager.exe', 'mingw64/bin/gcmcore.dll',
    'LICENSE.txt', 'mingw64/doc/git-credential-manager/NOTICE', 'usr/share/licenses/openssh/LICENCE',
  ]) assert.ok(fs.statSync(path.join(runtime, file)).size > 0, file)
  for (const file of ['post-install.bat', 'etc/post-install', 'etc/profile.d/bash_profile.sh', 'cmd/git-gui.exe', 'mingw64/bin/wish.exe']) {
    assert.equal(fs.existsSync(path.join(runtime, file)), false, file)
  }

  await t.test('the packaged shell runs a Perl hook without a system Git or profile setup', { skip: process.platform !== 'win32' }, () => {
    const home = path.join(root, 'clean home')
    fs.mkdirSync(home)
    fs.writeFileSync(path.join(home, '.bashrc'), '')
    const { SystemRoot, ComSpec } = process.env
    execFileSync(path.join(runtime, 'bin/bash.exe'), ['--login', '-c', `
      set -e -o pipefail
      fixture=$(cygpath -u "$FIXTURE")
      test "$HOME" -ef "$fixture"
      cd "$fixture"
      ps -ef >/dev/null
      sh -c 'printf "one two\\n"' | awk '{print $2}' | sed 's/two/three/' | grep -qx three
      /usr/bin/ssh -V
      /mingw64/bin/curl --version
      git init -q
      cat > .git/hooks/pre-commit <<'PERL'
#!/usr/bin/perl
use Unicode::Normalize;
open my $out, '>', 'hook-ran' or die $!;
print $out 'ok';
PERL
      chmod +x .git/hooks/pre-commit
      git hook run pre-commit
      test "$(cat hook-ran)" = ok
    `], {
      cwd: home, timeout: 30000, windowsHide: true, stdio: 'pipe',
      env: {
        SystemRoot, ComSpec, PATH: path.join(SystemRoot, 'System32'), GIT_CONFIG_NOSYSTEM: '1',
        FIXTURE: home, HOME: home, USERPROFILE: home, TEMP: home, TMP: home,
      },
    })
    assert.equal(fs.existsSync(path.join(home, '.bash_profile')), false)
    assertGitBashRuntime(runtime)
  })

  const bash = path.join(runtime, 'usr/bin/bash.exe')
  const bytes = fs.readFileSync(bash)
  bytes[bytes.length - 1] ^= 1
  fs.unlinkSync(bash)
  fs.writeFileSync(bash, bytes)
  assert.throws(() => assertGitBashRuntime(runtime), /SHA-256 mismatch/)
})
