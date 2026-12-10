/**
 * Shared test helper: build and run the real Go gateway (`gateway/`) once per
 * test file, plus the device-key identities its auth handshake needs. Tests
 * that use it skip when the Go toolchain is unavailable.
 */

import { spawn, execFileSync, type ChildProcess } from 'child_process'
import { generateKeyPairSync, createHash, sign as edSign, type KeyObject } from 'crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import net from 'net'

const REPO_ROOT = path.resolve(__dirname, '../../../../..')

export function hasGo(): boolean {
  try {
    execFileSync('go', ['version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

export interface TestIdentity {
  id: string
  privateKey: KeyObject
  publicKeyPem: string
}

/** Mirrors src/main/http/identity/device-key.ts deriveIdentityId (protocol §3.3). */
export function makeIdentity(): TestIdentity {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const der = publicKey.export({ type: 'spki', format: 'der' }) as Buffer
  const id = `id_${createHash('sha256').update(der).digest('base64url').slice(0, 32)}`
  return { id, privateKey, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) as string }
}

export function makeProof(identity: TestIdentity, nonce: string): Record<string, unknown> {
  return {
    method: 'device-key',
    identityId: identity.id,
    publicKey: identity.publicKeyPem,
    challenge: nonce,
    signature: edSign(null, Buffer.from(nonce, 'base64'), identity.privateKey).toString('base64'),
  }
}

async function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo
      srv.close(() => resolve(port))
    })
    srv.on('error', reject)
  })
}

export async function waitFor(cond: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout')
    await new Promise((r) => setTimeout(r, 25))
  }
}

export interface GoGateway {
  baseUrl: string
  /** Everything the gateway printed so far. */
  log: () => string
  stop: () => Promise<void>
}

/** Build the gateway into a temp dir and serve it on a free local port. */
export async function startGoGateway(options: { hostRetention?: string } = {}): Promise<GoGateway> {
  const workDir = mkdtempSync(path.join(tmpdir(), 'halo-go-gateway-'))
  const bin = path.join(workDir, 'halo-gateway')
  execFileSync('go', ['build', '-o', bin, './cmd/gateway'], {
    cwd: path.join(REPO_ROOT, 'gateway'),
    stdio: ['ignore', 'pipe', 'pipe'],
    // The electron-vitest environment strips parts of the shell profile; give
    // the Go toolchain an explicit cache so builds work regardless of HOME.
    env: { ...process.env, GOCACHE: path.join(workDir, 'gocache'), GOFLAGS: '-mod=mod' },
  })
  const args: string[] = []
  if (options.hostRetention) {
    const config = path.join(workDir, 'gateway.yaml')
    writeFileSync(config, `room:\n  hostRetention: ${options.hostRetention}\n`)
    args.push('-config', config)
  }
  const port = await pickFreePort()
  const baseUrl = `http://127.0.0.1:${port}`
  let output = ''
  const gateway: ChildProcess = spawn(bin, [...args, '-listen', `127.0.0.1:${port}`, '-log-level', 'info'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  gateway.stdout?.on('data', (chunk) => { output += chunk.toString() })
  gateway.stderr?.on('data', (chunk) => { output += chunk.toString() })

  const deadline = Date.now() + 10_000
  for (;;) {
    try {
      const res = await fetch(`${baseUrl}/healthz`)
      if (res.ok) break
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error('gateway did not become healthy')
    await new Promise((r) => setTimeout(r, 100))
  }

  return {
    baseUrl,
    log: () => output,
    stop: async () => {
      gateway.kill('SIGTERM')
      await new Promise((r) => setTimeout(r, 300))
      gateway.kill('SIGKILL')
      rmSync(workDir, { recursive: true, force: true })
    },
  }
}
