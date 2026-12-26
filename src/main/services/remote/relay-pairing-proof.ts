import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import { decodeFromStorage, encodeForStorage } from '../../foundation/crypto-envelope'

interface PairingProof {
  endpoint: string
  deviceId: string
  claimKey: string
  expiresAt: number
}

// Keep this desktop-only capability out of configuration snapshots and IPC.
function proofPath() {
  return join(app.getPath('userData'), 'relay-pairing.v1')
}

export function clearPairingProof() {
  try { rmSync(proofPath(), { force: true }) } catch {
    console.warn('[Relay] Could not remove the local pairing proof')
  }
}

export function readPairingProof(endpoint: string, deviceId: string): PairingProof | undefined {
  try {
    const proof: PairingProof = JSON.parse(decodeFromStorage(readFileSync(proofPath(), 'utf8')))
    const now = Date.now()
    if (Number.isFinite(proof.expiresAt) && proof.expiresAt > now && proof.expiresAt <= now + 300000 &&
        typeof proof.claimKey === 'string' && /^[a-f0-9]{64}$/.test(proof.claimKey)) {
      if (proof.endpoint === endpoint && proof.deviceId === deviceId) return proof
      console.warn('[Relay] Ignoring pairing proof for a different relay or device')
      return
    }
    console.warn('[Relay] Discarding expired or invalid pairing proof')
    clearPairingProof()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[Relay] Cannot restore pairing proof')
  }
}

export function savePairingProof(proof: PairingProof) {
  const file = proofPath()
  const temp = `${file}.${randomUUID()}`
  try {
    writeFileSync(temp, encodeForStorage(JSON.stringify(proof)), { flag: 'wx', mode: 0o600 })
    renameSync(temp, file)
  } catch {
    console.warn('[Relay] Cannot save pairing proof; restart recovery unavailable')
    try { rmSync(temp, { force: true }) } catch { console.warn('[Relay] Cannot remove temporary pairing proof') }
  }
}
