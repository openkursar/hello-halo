import { createHash } from 'crypto'
import { createReadStream, promises as fsp } from 'fs'
import { join } from 'path'
import { CliToolError } from './errors'
import { integrityOf, type PayloadInspection } from './payload'

/** Check the target and executable image type without loading or running the program. */
export function matchesNativeTarget(header: Buffer, size: number, target: string): boolean {
  const [platform, arch] = target.split('-')
  const arm = arch === 'arm64'
  if (header.length < 64 || (!arm && arch !== 'x64')) return false
  switch (platform) {
    case 'darwin': {
      const commands = header.readUInt32LE(16)
      const commandBytes = header.readUInt32LE(20)
      return header.readUInt32LE(0) === 0xfeedfacf && header.readUInt32LE(4) === (arm ? 0x0100000c : 0x01000007) &&
        header.readUInt32LE(12) === 2 && commands > 0 && commands * 8 <= commandBytes && 32 + commandBytes <= size
    }
    case 'linux': {
      const programHeaders = Number(header.readBigUInt64LE(32))
      const count = header.readUInt16LE(56)
      return header.readUInt32BE(0) === 0x7f454c46 && header[4] === 2 && header[5] === 1 && header[6] === 1 &&
        [2, 3].includes(header.readUInt16LE(16)) && header.readUInt16LE(18) === (arm ? 183 : 62) &&
        header.readBigUInt64LE(24) !== 0n && header.readUInt16LE(54) === 56 && count > 0 &&
        programHeaders >= 64 && programHeaders + count * 56 <= size
    }
    case 'win32': {
      const pe = header.readUInt32LE(60)
      if (header.readUInt16LE(0) !== 0x5a4d || pe < 64 || pe + 26 > header.length) return false
      const flags = header.readUInt16LE(pe + 22)
      const sections = header.readUInt16LE(pe + 6)
      const optionalSize = header.readUInt16LE(pe + 20)
      return header.readUInt32LE(pe) === 0x4550 && header.readUInt16LE(pe + 4) === (arm ? 0xaa64 : 0x8664) &&
        (flags & 0x2002) === 2 && optionalSize >= 112 && header.readUInt16LE(pe + 24) === 0x20b &&
        sections > 0 && pe + 24 + optionalSize + sections * 40 <= size
    }
    default: return false
  }
}

export async function inspectNativePayload(
  payload: string, entry: string, platform: string, maxBytes: number,
): Promise<PayloadInspection> {
  const roots = await fsp.readdir(payload, { withFileTypes: true })
  if (roots.length !== 1 || roots[0].name !== 'bin' || !roots[0].isDirectory()) {
    throw new CliToolError('PACKAGE_INVALID', 'native payload must contain only bin/')
  }
  const files = await fsp.readdir(join(payload, 'bin'), { withFileTypes: true })
  if (files.length !== 1 || `bin/${files[0].name}` !== entry || !files[0].isFile()) {
    throw new CliToolError('PACKAGE_INVALID', 'native payload must contain only the declared executable')
  }
  const path = join(payload, entry)
  const stat = await fsp.lstat(path)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size < 64 || stat.size > maxBytes) {
    throw new CliToolError('PACKAGE_INVALID', 'native executable is linked or has an invalid size')
  }
  const hash = createHash('sha256')
  const header = Buffer.alloc(Math.min(stat.size, 65536))
  let bytes = 0
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024, end: stat.size - 1 })) {
    if (bytes < header.length) chunk.copy(header, bytes)
    hash.update(chunk)
    bytes += chunk.length
  }
  if (bytes !== stat.size || !matchesNativeTarget(header, bytes, platform)) {
    throw new CliToolError('PACKAGE_INVALID', `expected a native executable for ${platform}`)
  }
  const integrity = integrityOf([{ path: entry, sha256: hash.digest('hex'), size: bytes }])
  return { integrity, bytes, files: 1 }
}
