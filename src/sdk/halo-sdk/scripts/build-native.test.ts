import { afterEach, describe, expect, it } from 'vitest';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertCrossToolchain, buildNative, nativeBuildPlan } from './build-native.mjs';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

describe('native build plan', () => {
  it('cross-compiles Windows MSVC targets through cargo-xwin only on hosts other than Windows', () => {
    for (const hostPlatform of ['darwin', 'linux']) {
      expect(nativeBuildPlan(['win32-x64', 'win32-arm64'], { env: {}, hostPlatform })).toEqual([
        { name: 'win32-x64', triple: 'x86_64-pc-windows-msvc', library: 'halo_node.dll', command: ['xwin', 'build'] },
        { name: 'win32-arm64', triple: 'aarch64-pc-windows-msvc', library: 'halo_node.dll', command: ['xwin', 'build'] },
      ]);
    }
    expect(nativeBuildPlan(['win32-x64'], { env: {}, hostPlatform: 'win32' })[0].command).toEqual(['build']);
  });

  it('keeps plain cargo builds for every other target and for an overridden non-MSVC triple', () => {
    const plan = nativeBuildPlan(['darwin-arm64', 'darwin-x64', 'linux-x64'], { env: {}, hostPlatform: 'darwin' });
    expect(plan.map(entry => entry.command)).toEqual([['build'], ['build'], ['build']]);
    const gnu = nativeBuildPlan(['win32-x64'], { env: { HALO_SDK_RUST_TARGET: 'x86_64-pc-windows-gnu' }, hostPlatform: 'darwin' });
    expect(gnu[0]).toMatchObject({ triple: 'x86_64-pc-windows-gnu', command: ['build'] });
  });

  it('rejects an unknown platform name', () => {
    expect(() => nativeBuildPlan(['win32-ia32'], { env: {}, hostPlatform: 'darwin' })).toThrow(/Unsupported native SDK platform: win32-ia32/);
  });
});

describe('cross toolchain check', () => {
  const windowsFromMac = nativeBuildPlan(['darwin-arm64', 'win32-x64'], { env: {}, hostPlatform: 'darwin' });

  it('names each missing tool and its fix on one line', () => {
    const absent = new Set(['cargo-xwin', 'clang-cl']);
    const probe = (file: string, args: string[]) => !absent.has(args[0] === 'xwin' ? 'cargo-xwin' : file);
    let message = '';
    try { assertCrossToolchain(windowsFromMac, { env: {}, probe }); } catch (error) { message = (error as Error).message; }
    expect(message).toContain('x86_64-pc-windows-msvc');
    expect(message).toContain('missing cargo-xwin, clang-cl');
    expect(message).toContain('cargo install --locked cargo-xwin');
    expect(message).not.toContain('\n');
  });

  it('accepts a complete toolchain', () => {
    expect(() => assertCrossToolchain(windowsFromMac, { env: {}, probe: () => true })).not.toThrow();
  });

  it('does not look for cross tools when nothing is cross-compiled', () => {
    const probed: string[] = [];
    const probe = (file: string) => { probed.push(file); return false; };
    assertCrossToolchain(nativeBuildPlan(['darwin-arm64', 'linux-x64'], { env: {}, hostPlatform: 'darwin' }), { env: {}, probe });
    assertCrossToolchain(nativeBuildPlan(['win32-x64'], { env: {}, hostPlatform: 'win32' }), { env: {}, probe });
    expect(probed).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')('cross build entry', () => {
  it('refuses a Windows target without cargo-xwin before compiling anything', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sdk-build-native-'));
    directories.push(directory);
    const calls = join(directory, 'cargo-calls.log');
    const cargo = join(directory, 'cargo');
    await writeFile(cargo, `#!/bin/sh\necho "$*" >> "${calls}"\nexit 1\n`);
    await chmod(cargo, 0o755);
    const saved = { CARGO: process.env.CARGO, HALO_SDK_NATIVE_TARGETS: process.env.HALO_SDK_NATIVE_TARGETS };
    Object.assign(process.env, { CARGO: cargo, HALO_SDK_NATIVE_TARGETS: `${process.platform}-${process.arch},win32-x64` });
    try {
      await expect(buildNative({ outputDirectory: join(directory, 'native') })).rejects.toThrow(/missing cargo-xwin/);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
    expect((await readFile(calls, 'utf8')).trim().split('\n')).toEqual(['xwin --version']);
  });
});
