import { describe, expect, it, vi } from 'vitest'
import { randomBytes } from 'crypto'
import { mkdirSync } from 'fs'
import { join } from 'path'
import { strToU8, zipSync } from 'fflate'
import { readZip, sha256Sliced } from '../../../../src/main/services/cli-tools/contract/zip'
import { readBundle } from '../../../../src/main/services/cli-tools/contract/bundle'
import { buildBundle, makeTempDir, removeTree, writePackage } from './helpers'

/** Counts event-loop turns until stopped: a stalled main thread counts none. */
function turnCounter() {
  let turns = 0
  let running = true
  const tick = (): void => {
    if (!running) return
    turns += 1
    setImmediate(tick)
  }
  setImmediate(tick)
  return { stop: () => { running = false; return turns } }
}

describe('zip reading off the main thread', () => {
  it('reads stored, deflated, empty and directory entries with their declared sizes', async () => {
    const zip = zipSync({
      'a.txt': [strToU8('hello'), { level: 0 }],
      'dir/': new Uint8Array(0),
      'dir/b.js': strToU8('x'.repeat(10_000)),
      'empty': new Uint8Array(0),
      'naïve.txt': strToU8('unicode name'),
    })
    const seen: string[] = []
    const files = await readZip(zip, entry => { seen.push(entry.name) })
    expect(seen).toEqual(['a.txt', 'dir/', 'dir/b.js', 'empty', 'naïve.txt'])
    expect(Buffer.from(files.get('a.txt')!).toString()).toBe('hello')
    expect(files.get('dir/b.js')!.byteLength).toBe(10_000)
    expect(files.get('empty')!.byteLength).toBe(0)
    expect(Buffer.from(files.get('naïve.txt')!).toString()).toBe('unicode name')
  })

  it('refuses before inflating anything when the admission check throws', async () => {
    const zip = zipSync({ 'ok.txt': strToU8('1'), 'bad.txt': strToU8('2') })
    await expect(readZip(zip, entry => { if (entry.name === 'bad.txt') throw new Error('refused') })).rejects.toThrow('refused')
  })

  it('refuses an entry that inflates beyond the size its directory declares', async () => {
    const zip = zipSync({ 'bomb.bin': new Uint8Array(1024 * 1024) })
    // Lower the declared size in the central directory and the local header.
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength)
    for (let at = 0; at < zip.byteLength - 4; at++) {
      const sig = view.getUint32(at, true)
      if (sig === 0x02014b50) view.setUint32(at + 24, 1024, true)
      if (sig === 0x04034b50) view.setUint32(at + 22, 1024, true)
    }
    await expect(readZip(zip, () => undefined)).rejects.toThrow()
  })

  it('refuses a declared entry count before parsing a single directory entry', async () => {
    const zip = zipSync({ 'a.txt': strToU8('1') })
    // Claim 65534 entries in the end record, as a crafted archive would.
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength)
    const end = zip.byteLength - 22
    expect(view.getUint32(end, true)).toBe(0x06054b50)
    view.setUint16(end + 8, 0xfffe, true)
    view.setUint16(end + 10, 0xfffe, true)
    const admit = vi.fn()
    await expect(readZip(zip, admit, count => { if (count > 100) throw new Error(`${count} entries`) })).rejects.toThrow('65534 entries')
    expect(admit).not.toHaveBeenCalled()
  })

  it('refuses something that is not a zip', async () => {
    await expect(readZip(strToU8('not a zip at all, just text'), () => undefined)).rejects.toThrow('not a zip file')
  })

  it('hashes in slices to the same digest', async () => {
    const bytes = randomBytes(9 * 1024 * 1024)
    const { createHash } = await import('crypto')
    expect(await sha256Sliced(bytes)).toBe(createHash('sha256').update(bytes).digest('hex'))
  })

  it('keeps the event loop turning while a large bundle is verified and unpacked', async () => {
    const dir = makeTempDir()
    try {
      const pkgs = join(dir, 'pkgs')
      mkdirSync(pkgs)
      const payload = { 'index.js': 'console.log(1)\n', 'data.bin': new Uint8Array(randomBytes(12 * 1024 * 1024)) }
      const hcli = writePackage(pkgs, { version: '1.0.0', payload })
      const shipped = buildBundle({ hcli })
      const counter = turnCounter()
      const bundle = await readBundle(shipped.bytes, shipped.ref, { mode: 'off', keys: new Map() })
      const turns = counter.stop()
      expect(bundle.hcli.byteLength).toBeGreaterThan(12 * 1024 * 1024)
      expect(turns).toBeGreaterThanOrEqual(4)
    } finally {
      removeTree(dir)
    }
  })
})
