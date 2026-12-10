const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { ENGINE_RUNTIMES, validateNativeRuntime } = require('../engine-runtimes.cjs');

const SDK_DIR = path.join('src', 'sdk', 'halo-sdk');

/**
 * Rebuild the nested Halo SDK so a package carries its current source.
 * The app depends on it as `file:src/sdk/halo-sdk` and ships its dist/, which
 * `npm run build` never touches.
 *
 * `targets` are the platforms being packaged (e.g. `win32-x64`). The build
 * host's own library is built with them, so the checkout's SDK still loads
 * after packaging for another platform. Without `targets`,
 * HALO_SDK_NATIVE_TARGETS or the host alone is built.
 */
function buildHaloSdk(root, { env = process.env, execFile = execFileSync, targets, platform = process.platform, arch = process.arch } = {}) {
  const { packageId, requiredFiles } = ENGINE_RUNTIMES.halo;
  const sdk = path.join(root, SDK_DIR);
  const manifestPath = path.join(sdk, 'package.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Halo SDK source not found at ${SDK_DIR}; check it out there before packaging.`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.name !== packageId || !manifest.scripts?.build) {
    throw new Error(`${SDK_DIR}/package.json is not a buildable ${packageId}.`);
  }
  if (!fs.existsSync(path.join(sdk, 'node_modules'))) {
    throw new Error(`Halo SDK dependencies are missing; run npm install in ${SDK_DIR} first.`);
  }
  const installed = path.join(root, 'node_modules', ...packageId.split('/'));
  if (!fs.existsSync(installed) || fs.realpathSync(installed) !== fs.realpathSync(sdk)) {
    throw new Error(`node_modules/${packageId} does not link to ${SDK_DIR}; run npm install at the repository root.`);
  }
  const host = `${platform}-${arch}`;
  const nativeTargets = targets ? [...new Set([host, ...targets])].join(',') : env.HALO_SDK_NATIVE_TARGETS || host;
  console.log(`[halo-sdk] Building ${SDK_DIR} (${nativeTargets})...`);
  console.log(`[halo-sdk] SDK ${describeRevision(sdk, execFile)}`);
  const windows = platform === 'win32';
  execFile(windows ? 'npm.cmd' : 'npm', ['run', 'build'], {
    cwd: sdk, env: { ...env, HALO_SDK_NATIVE_TARGETS: nativeTargets }, stdio: 'inherit', shell: windows,
  });
  const missing = requiredFiles.filter(file => !fs.existsSync(path.join(sdk, file)));
  if (missing.length) throw new Error(`Halo SDK build did not produce ${missing.join(', ')}.`);
  for (const target of nativeTargets.split(',')) {
    const [targetPlatform, targetArch] = target.split('-');
    validateNativeRuntime(ENGINE_RUNTIMES.halo, file => fs.readFileSync(path.join(sdk, file)), targetPlatform, targetArch);
  }
}

/** `--targets win32-x64,...` selects the platforms being packaged. */
function parseTargets(argv) {
  if (argv.length === 0) return undefined;
  if (argv.length !== 2 || argv[0] !== '--targets' || !/^[a-z0-9]+-[a-z0-9]+(,[a-z0-9]+-[a-z0-9]+)*$/.test(argv[1])) {
    throw new Error('Usage: node scripts/lib/halo-sdk-build.cjs [--targets <platform-arch>[,...]]');
  }
  return argv[1].split(',');
}

/** The checkout a package is built from, so uncommitted SDK work is visible in the build log. */
function describeRevision(sdk, execFile) {
  const git = args => String(execFile('git', args, { cwd: sdk, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })).trim();
  try {
    const top = fs.realpathSync(git(['rev-parse', '--show-toplevel']));
    if (top !== fs.realpathSync(sdk) && top !== fs.realpathSync(path.resolve(sdk, '..', '..', '..'))) return 'revision unknown (not a git checkout)';
    const changed = git(['--no-optional-locks', 'status', '--porcelain', '--', '.']).split('\n').filter(Boolean).length;
    return `${git(['rev-parse', '--short', 'HEAD'])} · ${changed} uncommitted`;
  } catch {
    return 'revision unknown (git unavailable)';
  }
}

module.exports = { buildHaloSdk };

if (require.main === module) {
  try {
    buildHaloSdk(path.resolve(__dirname, '..', '..'), { targets: parseTargets(process.argv.slice(2)) });
  } catch (error) {
    console.error(`[halo-sdk] ${error.message}`);
    process.exitCode = 1;
  }
}
