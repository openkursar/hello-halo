import { describe, expect, it } from 'vitest'
import { DEFAULT_ARCHIVE_LIMITS as limits } from '../../../../src/main/services/cli-tools/contract/archive'
import { inspectAsar } from '../../../../src/main/services/cli-tools/contract/asar'
import { asarWithHeader, buildAsar } from './asar-fixture'
import { integrityOfFiles, nativeImage } from './helpers'

function reject(data: Buffer, code = 'PACKAGE_INVALID') {
  return expect(inspectAsar(data, limits)).rejects.toMatchObject({ name: 'CliToolError', code })
}

const empty = '{"size":0,"offset":"0"}'
const header = `{"files":{"a":${empty}}}`

describe('registry ASAR payload', () => {
  it('preserves the loose payload digest across directory, byte and UTF-16 ordering differences', async () => {
    const files = {
      'bin/tool.js': 'console.log("✓")', 'bin.js': 'before the directory', 'empty': '', 'empty2': '',
      'a/2': 'two', 'a/10': 'ten', 'a/😀': 'before private use', 'a/\ue000': 'after the emoji',
      'constructor': 'constructor', ['__proto__']: 'prototype', 'a&b\u2028<>\u2029"': Buffer.from([255, 0]),
    }
    const data = buildAsar(files)
    const view = Buffer.concat([Buffer.from([1]), data, Buffer.from([2])]).subarray(1, 1 + data.length)
    const result = await inspectAsar(view, limits)
    expect(result).toEqual({
      files: Object.keys(files).length, bytes: Object.values(files).reduce((n, value) => n + Buffer.byteLength(value), 0),
      entries: new Set(Object.keys(files)), integrity: integrityOfFiles(files),
    })
    expect(view.equals(data)).toBe(true)
    view[view.length - 1] ^= 1
    expect((await inspectAsar(view, limits)).integrity).not.toBe(result.integrity)
  })

  it('rejects malformed framing, padding, UTF-8 and index sizes', async () => {
    const sample = asarWithHeader(header)
    for (const index of [0, 4, 8, 12]) {
      const bad = Buffer.from(sample)
      bad.writeUInt32LE(0xffffffff, index)
      await reject(bad)
    }
    await reject(sample.subarray(0, 15))
    await reject(sample.subarray(0, sample.length - 1))
    const padded = Buffer.from(sample)
    expect(padded.length).toBeGreaterThan(16 + padded.readUInt32LE(12))
    padded[padded.length - 1] = 1
    await reject(padded)
    const badName = Buffer.from(sample)
    badName[16 + header.indexOf('a')] = 0xff
    await reject(badName)
    const oversized = Buffer.alloc(16 + 16 * 1024 * 1024 + 4)
    for (const [i, value] of [4, oversized.length - 8, oversized.length - 12, oversized.length - 16].entries()) {
      oversized.writeUInt32LE(value, i * 4)
    }
    await expect(inspectAsar(oversized, limits)).rejects.toThrow('index exceeds size limit')
  })

  it.each([
    '{}', '{"files":{}}', '{"files":[]}', `${header}\n`, `{"files":{"a":{"files":{}}}}`,
    `{"files":{"a":${empty}},"files":{"a":${empty}}}`, `{"files":{"a":${empty}},"link":"a"}`,
    `{"files":{"b":${empty},"a":${empty}}}`, `{"files":{"\\u0061":${empty}}}`,
    `{"files":{"\\ud800":${empty}}}`, `{"files":{"a":{"link":"b"}}}`,
    ...['"unpacked":false', '"link":"x"', '"executable":false', '"size":0', '"offset":"0"', '"files":{}']
      .map(extra => `{"files":{"a":{"size":0,"offset":"0",${extra}}}}`),
    ...['-1', '1.0', '1e0', '00', '"0"', '4294967296', 'null'].map(size => `{"files":{"a":{"size":${size},"offset":"0"}}}`),
    ...['0', '"00"', '"-1"', '""', '"0x0"', '"1e2"', '"9007199254740993"'].map(offset => `{"files":{"a":{"size":0,"offset":${offset}}}}`),
  ])('refuses ambiguous or unsupported index %s', async raw => {
    await reject(asarWithHeader(raw))
  })

  it('rejects duplicate keys and case aliases even for directory components', async () => {
    await reject(asarWithHeader(`{"files":{"a":${empty},"a":${empty}}}`), 'PATH_UNSAFE')
    await reject(buildAsar({ 'A/index.js': '', 'a/file': '' }), 'PATH_UNSAFE')
    await reject(buildAsar({ 'A': '', 'a/file': '' }), 'PATH_UNSAFE')
  })

  it.each(['', '.', '..', '../escape', 'a/b', '\\root', 'C:', 'name:stream', 'n\0ul', 'a\n', 'a\x7f', 'nested.AsAr'])('refuses unsafe segment %j', async name => {
    await reject(asarWithHeader(`{"files":{${JSON.stringify(name)}:${empty}}}`), 'PATH_UNSAFE')
  })

  it('bounds depth and length including the original payload prefix', async () => {
    const deepest = 'a/'.repeat(63) + 'z'
    const longest = '😀'.repeat(252)
    expect((await inspectAsar(buildAsar({ [deepest]: '', [longest]: '' }), limits)).files).toBe(2)
    await reject(buildAsar({ [`x/${deepest}`]: '' }), 'PATH_UNSAFE')
    await reject(buildAsar({ [`${longest}z`]: '' }), 'PATH_UNSAFE')
    await reject(buildAsar({ 'nested.asar/file': '' }), 'PATH_UNSAFE')
  })

  it('charges directory nodes to the remaining entry budget and the full archive to expanded bytes', async () => {
    const data = buildAsar({ 'bin/one': '1', 'bin/two': '2' })
    const exact = { ...limits, maxEntries: 3, maxExtractedBytes: data.length }
    expect((await inspectAsar(data, exact)).bytes).toBe(2)
    await expect(inspectAsar(data, { ...exact, maxEntries: 2 })).rejects.toMatchObject({ code: 'PACKAGE_INVALID' })
    await expect(inspectAsar(data, { ...exact, maxExtractedBytes: data.length - 1 })).rejects.toMatchObject({ code: 'PACKAGE_INVALID' })
    await reject(buildAsar({ 'lib/package.json': Buffer.alloc(1024 * 1024 + 1) }))
  })

  it('requires exactly one consecutive range per file in logical path order', async () => {
    const data = buildAsar({ a: 'a', b: 'b' })
    await reject(data.subarray(0, data.length - 1))
    await reject(Buffer.concat([data, Buffer.from('extra')]))
    for (const [a, b] of [[0, 0], [1, 0], [0, 2]]) {
      await reject(asarWithHeader(`{"files":{"a":{"size":1,"offset":"${a}"},"b":{"size":1,"offset":"${b}"}}}`, Buffer.from('ab')))
    }
  })

  it('applies the same native and install-script refusals to nested files without running them', async () => {
    for (const [name, bytes] of Object.entries({
      'lib/addon.NODE': '', 'lib/binding.gyp': '', 'image': nativeImage('linux', false),
      'lib/object': nativeImage('darwin', true), 'lib/file.dll': nativeImage('win32', false),
    })) await reject(buildAsar({ [name]: bytes }), 'NATIVE_NOT_ALLOWED')
    for (const metadata of [{ scripts: { postinstall: 'install' } }, { cpu: [] }, { gypfile: true }, { optionalDependencies: { 'pkg-linux-x64': '*' } }]) {
      await reject(buildAsar({ 'node_modules/pkg/package.json': JSON.stringify(metadata) }), 'NATIVE_NOT_ALLOWED')
    }
    expect((await inspectAsar(buildAsar({ 'package.json': 'malformed' }), limits)).files).toBe(1)
  })

  it('allows other main-process tasks to run during both large and many-small-file inspections', async () => {
    for (const data of [buildAsar({ 'large': Buffer.alloc(9 * 1024 * 1024) }),
      buildAsar(Object.fromEntries(Array.from({ length: 6000 }, (_, i) => [`d/${i}`, 'x'])))]) {
      let served = false
      setImmediate(() => { served = true })
      await inspectAsar(data, limits)
      expect(served).toBe(true)
    }
  })
})
