import { describe, expect, it } from 'vitest'
import { matchesNativeTarget } from '../../../../src/main/services/cli-tools/contract/native'
import { nativeImage as image } from './helpers'

describe('native command image targets', () => {
  it.each(['darwin', 'win32', 'linux'])('checks %s architecture and bounds', platform => {
    for (const arch of ['arm64', 'x64']) {
      const target = `${platform}-${arch}`
      const header = image(platform, arch === 'arm64')
      expect(matchesNativeTarget(header, header.length, target)).toBe(true)
      expect(matchesNativeTarget(image(platform, arch !== 'arm64'), header.length, target)).toBe(false)
      expect(matchesNativeTarget(header.subarray(0, 64), 64, target)).toBe(false)
    }
  })

  it('rejects libraries and a PE header outside the readable prefix', () => {
    const macho = image('darwin', true)
    macho.writeUInt32LE(6, 12)
    expect(matchesNativeTarget(macho, macho.length, 'darwin-arm64')).toBe(false)
    const elf = image('linux', false)
    elf.writeBigUInt64LE(0n, 24)
    expect(matchesNativeTarget(elf, elf.length, 'linux-x64')).toBe(false)
    const pe = image('win32', false)
    pe.writeUInt16LE(0x2002, 150)
    expect(matchesNativeTarget(pe, pe.length, 'win32-x64')).toBe(false)
    pe.writeUInt32LE(0xffffffff, 60)
    expect(matchesNativeTarget(pe, pe.length, 'win32-x64')).toBe(false)
  })
})
