import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFile, cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireBuildLock, createStagingDirectory, prepareBuildWorkspace, publishDistribution } from './build-distribution.mjs';

const sdk = fileURLToPath(new URL('..', import.meta.url));
const workspace = sdk;
const targets = {
  'darwin-arm64': ['aarch64-apple-darwin', 'libhalo_node.dylib'],
  'darwin-x64': ['x86_64-apple-darwin', 'libhalo_node.dylib'],
  'win32-x64': ['x86_64-pc-windows-msvc', 'halo_node.dll'],
  'win32-arm64': ['aarch64-pc-windows-msvc', 'halo_node.dll'],
  'linux-x64': ['x86_64-unknown-linux-gnu', 'libhalo_node.so'],
  'linux-arm64': ['aarch64-unknown-linux-gnu', 'libhalo_node.so'],
};

const { sourceIdentity } = createRequire(import.meta.url)('./source-identity.cjs');

function cargo(args, options = {}) {
  const result = spawnSync(process.env.CARGO || 'cargo', args, { cwd: workspace, stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Native SDK cargo ${args[0]} failed (${result.status ?? result.signal})`);
  return result;
}

export function nativeBuildPlan(requested, { env = process.env, hostPlatform = process.platform } = {}) {
  return requested.map(name => {
    const target = targets[name];
    if (!target) throw new Error(`Unsupported native SDK platform: ${name}`);
    const triple = env.HALO_SDK_RUST_TARGET || target[0];
    // Only Windows hosts carry the MSVC linker and Windows SDK libraries;
    // elsewhere cargo-xwin supplies them for the same MSVC target.
    const command = triple.endsWith('-pc-windows-msvc') && hostPlatform !== 'win32' ? ['xwin', 'build'] : ['build'];
    return { name, triple, library: target[1], command };
  });
}

function available(file, args, env) {
  const result = spawnSync(file, args, { cwd: workspace, env, stdio: 'ignore' });
  return !result.error && result.status === 0;
}

/** Refuses before any compilation when a cross-compiled target lacks its toolchain. */
export function assertCrossToolchain(plan, { env = process.env, probe = available } = {}) {
  const crossTargets = plan.filter(entry => entry.command[0] === 'xwin').map(entry => entry.triple);
  if (!crossTargets.length) return;
  const missing = [[env.CARGO || 'cargo', ['xwin', '--version'], 'cargo-xwin'], ['clang-cl', ['--version'], 'clang-cl'], ['llvm-ar', ['--version'], 'llvm-ar']]
    .filter(([file, args]) => !probe(file, args, env)).map(([, , name]) => name);
  if (missing.length) {
    throw new Error(`Cross-compiling ${crossTargets.join(', ')} needs cargo-xwin and LLVM on PATH (missing ${missing.join(', ')}): run cargo install --locked cargo-xwin and add LLVM's bin directory to PATH`);
  }
}

async function notices(output, targetTriples) {
  const included = new Map();
  for (const triple of new Set(targetTriples)) {
    const result = cargo(['metadata', '--format-version', '1', '--locked', '--filter-platform', triple], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
    const metadata = JSON.parse(result.stdout);
    const resolved = new Set(metadata.resolve.nodes.map(node => node.id));
    for (const pkg of metadata.packages) {
      if (pkg.source !== null && resolved.has(pkg.id)) included.set(pkg.id, pkg);
    }
  }
  const packages = [...included.values()].sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`));
  const sections = ['Halo SDK Rust dependency notices'];
  for (const pkg of packages) {
    const directory = dirname(pkg.manifest_path);
    const files = (await readdir(directory)).filter(name => /^(licen[cs]e|copying|notice)([._-]|$)/i.test(name));
    const texts = [];
    for (const name of files) {
      try { texts.push(await readFile(join(directory, name), 'utf8')); }
      catch (error) { if (error.code !== 'EISDIR') throw error; }
    }
    if (pkg.name === 'tree-sitter') {
      // The published crate omits its upstream root license and nests ICU's notice.
      texts.push(await readFile(join(workspace, 'crates/halo-core/src/core/bash_permissions/LICENSE.tree-sitter'), 'utf8'));
      texts.push(await readFile(join(directory, 'src/unicode/LICENSE'), 'utf8'));
    }
    sections.push(`${pkg.name}@${pkg.version}\nLicense: ${pkg.license ?? 'See upstream license'}\n${texts.join('\n')}`);
  }
  for (const file of ['glob_matcher/LICENSE.minimatch', 'glob_matcher/LICENSE.braces', 'file/LICENSE.node-path']) {
    const source = join(workspace, 'crates/halo-core/src/tools', file);
    sections.push(`Ported source: ${basename(file)}\n${await readFile(source, 'utf8')}`);
  }
  await writeFile(join(output, 'THIRD-PARTY-NOTICES.txt'), `${sections.join('\n\n')}\n`);
}

export async function buildNative({ outputDirectory = join(sdk, 'dist/native') } = {}) {
  const requested = (process.env.HALO_SDK_NATIVE_TARGETS || `${process.platform}-${process.arch}`).split(',');
  const plan = nativeBuildPlan(requested);
  assertCrossToolchain(plan);
  const output = resolve(outputDirectory);
  await mkdir(output, { recursive: true });
  if (!existsSync(join(workspace, 'Cargo.lock'))) cargo(['generate-lockfile']);
  const buildId = sourceIdentity(workspace);
  const targetDirectory = resolve(workspace, process.env.CARGO_TARGET_DIR || 'target');
  const artifacts = [];
  for (const { name, triple, library, command } of plan) {
    const deploymentTarget = name.startsWith('darwin-') ? process.env.MACOSX_DEPLOYMENT_TARGET || (name === 'darwin-arm64' ? '11.0' : '10.15') : undefined;
    cargo([...command, '--locked', '--release', '-p', 'halo-node', '--target', triple, '--target-dir', targetDirectory], {
      env: { ...process.env, HALO_SDK_BUILD_ID: buildId,
        ...(deploymentTarget ? { MACOSX_DEPLOYMENT_TARGET: deploymentTarget } : {}),
      },
    });
    const source = join(targetDirectory, triple, 'release', library);
    if (!existsSync(source)) throw new Error(`Native SDK build did not produce ${library}`);
    const filename = `halo-sdk.${name}.node`;
    await copyFile(source, join(output, filename));
    if (name === `${process.platform}-${process.arch}`) {
      const native = createRequire(import.meta.url)(join(output, filename));
      const info = JSON.parse(native.runtimeInfo());
      if (info.implementation !== 'rust' || info.abiVersion !== 1 || info.buildId !== buildId) {
        throw new Error('Built native SDK identity does not match its source');
      }
    }
    artifacts.push({ platform: name, target: triple, filename, ...(deploymentTarget ? { deploymentTarget } : {}),
      sha256: createHash('sha256').update(await readFile(source)).digest('hex') });
  }
  if (sourceIdentity(workspace) !== buildId) throw new Error('Native SDK sources changed during compilation; rebuild a stable snapshot');
  await notices(output, artifacts.map(artifact => artifact.target));
  await writeFile(join(output, 'build-info.json'), `${JSON.stringify({ implementation: 'rust', abiVersion: 1, buildId, artifacts }, null, 2)}\n`);
  console.log(`[halo-sdk] Rust native library ${buildId.slice(0, 12)}: ${requested.join(', ')}`);
}

export async function buildNativeOnly({ sdkDirectory = sdk, compile = buildNative } = {}) {
  const lock = await acquireBuildLock(sdkDirectory);
  try {
    await prepareBuildWorkspace(sdkDirectory);
    const current = join(sdkDirectory, 'dist');
    const staging = await createStagingDirectory(sdkDirectory);
    try {
      if (existsSync(current)) await cp(current, staging, { recursive: true });
      await compile({ outputDirectory: join(staging, 'native') });
      const nativeOnly = !existsSync(join(staging, 'runtime-manifest.json'));
      if (!nativeOnly) {
        const manifest = JSON.parse(await readFile(join(staging, 'runtime-manifest.json'), 'utf8'));
        const native = JSON.parse(await readFile(join(staging, 'native/build-info.json'), 'utf8'));
        manifest.assets = [...manifest.assets.filter(file => file !== 'dist/native/build-info.json' && file !== 'dist/native/THIRD-PARTY-NOTICES.txt' && !/^dist\/native\/halo-sdk\.[a-z0-9-]+\.node$/.test(file)),
          'dist/native/build-info.json', 'dist/native/THIRD-PARTY-NOTICES.txt',
          ...native.artifacts.map(artifact => `dist/native/${artifact.filename}`)].sort();
        await writeFile(join(staging, 'runtime-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
      }
      await publishDistribution(sdkDirectory, staging, { nativeOnly });
    } catch (error) {
      await rm(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(error => {
        console.warn(`[halo-sdk] Could not remove failed native build staging ${staging}: ${error.message}`);
      });
      throw error;
    }
  } finally {
    await lock.release();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildNativeOnly();
}
