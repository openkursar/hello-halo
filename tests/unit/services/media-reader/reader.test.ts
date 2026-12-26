import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { formatMediaResult } from '../../../../src/main/services/agent/toolsets/media-result'
import { existsSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMediaMcpServer } from '../../../../src/main/services/agent/toolsets/media'
import { readMedia, type MediaRequest } from '../../../../src/main/services/media-reader'

const generator = process.env.HALO_TEST_MEDIA_GENERATOR ?? (process.env.PATH ?? '').split(delimiter)
  .map(dir => join(dir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')).find(path => existsSync(path)) ?? 'ffmpeg'
const ffmpegPath = process.env.HALO_TEST_MEDIA_DECODER ?? generator
vi.mock('../../../../src/main/services/media-runtime', () => ({ resolveFfmpegPath: () => ffmpegPath }))
const version = spawnSync(generator, ['-version'], { encoding: 'utf8' }).stdout
const available = !!version && (!!process.env.HALO_TEST_MEDIA_DECODER || Number(/ffmpeg version (\d+)/.exec(version)?.[1]) >= 7)

it.each([
  { images: true, sound: false, modes: ['info', 'overview', 'frames'] },
  { images: false, sound: true, modes: ['info', 'audio'] },
  { images: true, sound: true, modes: ['info', 'overview', 'frames', 'audio', 'both'] },
  { images: false, sound: false, modes: [] },
])('advertises only usable reads for images=$images sound=$sound', ({ images, sound, modes }) => {
  const server = createMediaMcpServer('/work', images, sound)
  const tools = server.instance.listTools()
  const inspect = tools.find(item => item.name === 'inspect_media')!
  expect(inspect.inputSchema?.properties).toMatchObject({ analysis: { enum: ['auto', 'video', 'audio'] }, audioTrack: expect.any(Object) })
  const consent = /cannot hear.*Complete what you can.*tell the user and ask before trying alternative methods.*unless they have already requested one/
  if (!sound) {
    expect(inspect.description).toMatch(consent)
    expect(inspect.description).toMatch(images ? /video frames and sound timing, but not speech or music/ : /only analyze local event timing, not video frames, speech or music/)
  } else expect(inspect.description).not.toContain('transcription')
  const read = tools.find(item => item.name === 'read_media')
  if (!modes.length) return expect(read).toBeUndefined()
  const fields = read!.inputSchema!.properties as Record<string, unknown>
  if (images && sound) expect(fields.mode).toMatchObject({ enum: modes })
  else {
    const mode = fields.mode as { type: string; description: string }
    expect(mode.type).toBe('string')
    expect(mode.description.match(/\b(info|overview|frames|both|audio)\b/g)).toEqual(modes)
  }
  expect('audioTrack' in fields).toBe(sound)
  expect('sampleAt' in fields).toBe(images && sound)
  for (const key of ['times', 'interval', 'crop', 'format', 'skip', 'limit', 'maxEdge']) expect(key in fields, key).toBe(images)
  if (!sound) expect(read!.description).toMatch(consent)
  else expect(read!.description).not.toContain('transcription')
})

it('rejects an unknown mode before opening a file and does not suggest hidden alternatives', async () => {
  const { instance } = createMediaMcpServer('/work', true, false)
  const result = await instance.callTool('read_media', { path: 'unopened.wav', mode: 'listen' })
  expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('Use info, overview or frames.') }] })
  expect(JSON.stringify(result)).not.toMatch(/audio|both|transcription/)
  expect(await instance.callTool('read_media', { path: 'unopened.wav', mode: 'frames', transcribe: true }))
    .toMatchObject({ isError: true, content: [{ text: expect.stringContaining('Unknown argument') }] })
})

it('rejects unsafe paths and invalid requests before starting a decoder', async () => {
  for (const path of ['https://example.invalid/a.mp4', '//example.invalid/share', 'pipe:0', '../movie']) {
    await expect(readMedia(path, { mode: 'info' }, { ffmpegPath })).rejects.toThrow(/local/)
  }
  for (const request of [
    { start: NaN }, { end: Infinity }, { start: 3, end: 2 }, { interval: 0 }, { limit: 6 },
    { times: [1, 2, 3, 4, 5, 6] }, { maxEdge: 4096 }, { crop: { width: '1;movie=other', height: 2, x: 0, y: 0 } }
  ]) {
    await expect(readMedia('/movie', { mode: 'frames', ...request } as MediaRequest, { ffmpegPath })).rejects.toThrow(/Expected|Invalid|Supply/)
  }
})

it.skipIf(!available && !process.env.HALO_TEST_MEDIA_DECODER)('round-trips a one-frame event through its tool label without relaxing the seek threshold', async () => {
  const file = fileURLToPath(new URL('../../../e2e/fixtures/media-events.mp4', import.meta.url))
  const request: MediaRequest = { mode: 'frames', times: [2, 52 / 24], format: 'png' }
  const original = await readMedia(file, request, { ffmpegPath })
  const labels = formatMediaResult(original, request).content.flatMap(part =>
    part.type === 'text' && part.text.startsWith('Frame at ') ? [part.text] : [])
  expect(labels).toEqual(['Frame at 2.000000 s', 'Frame at 2.1666666666666665 s'])
  const replay = await readMedia(file, { ...request, times: [Number(labels[1].split(' ')[2]), 2.166667] }, { ffmpegPath })
  expect(replay.frames.map(frame => frame.time)).toEqual([52 / 24, 53 / 24])
  expect(replay.frames[0].bytes.equals(original.frames[1].bytes)).toBe(true)
  expect(replay.frames[1].bytes.equals(original.frames[1].bytes)).toBe(false)
})

describe.skipIf(!available)('local media decoding with synthetic sources', () => {
  let root: string
  const media = (file: string, request: MediaRequest, signal?: AbortSignal) =>
    readMedia(join(root, file), request, { ffmpegPath, signal })

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'halo-media-'))
    function generate(file: string, ...args: string[]) {
      const result = spawnSync(generator, ['-loglevel', 'error', ...args, join(root, file)])
      if (result.status !== 0) throw new Error(result.stderr.toString())
    }
    const video = ['-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=10:d=2']
    generate('vfr.mkv', ...video, '-itsoffset', '0.5', '-f', 'lavfi', '-i', 'sine=d=1:sample_rate=24000',
      '-vf', "select='not(between(n,3,5))'", '-fps_mode', 'passthrough', '-c:v', 'mpeg4', '-c:a', 'pcm_s16le')
    generate('film.mp4', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=24000/1001:d=3', '-c:v', 'mpeg4')
    generate('offset.ts', ...video, '-itsoffset', '0.5', '-f', 'lavfi', '-i', 'sine=d=1:sample_rate=48000',
      '-c:v', 'mpeg2video', '-c:a', 'mp2', '-output_ts_offset', '10')
    generate('grid.mkv', '-f', 'lavfi', '-i', 'testsrc2=size=64x48:rate=2:d=92',
      '-f', 'lavfi', '-i', 'sine=d=92:sample_rate=24000', '-c:v', 'mpeg4', '-c:a', 'pcm_s16le')
    generate('tone.wav', '-f', 'lavfi', '-i', 'sine=d=31:sample_rate=48000', '-c:a', 'pcm_s16le')
    await writeFile(join(root, 'fake.mp4'), 'ffconcat version 1.0\nfile tone.wav\n')
  })

  afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }) })

  it('paginates every VFR frame exactly once and aligns delayed sound with the same page', async () => {
    const first = await media('vfr.mkv', { mode: 'both', end: 1 })
    expect(first.frames.map(frame => frame.time)).toEqual([0, 0.1, 0.2, 0.6, 0.7])
    expect(first.nextStart).toBe(0.8)
    expect(first.audio?.end).toBe(0.8)
    const pcm = first.audio!.bytes.subarray(44)
    expect(pcm.subarray(0, 48000).every(byte => !byte)).toBe(true)
    expect(pcm.subarray(48000).some(byte => byte)).toBe(true)
    const last = await media('vfr.mkv', { mode: 'both', start: first.nextStart, end: 1 })
    expect(last.frames.map(frame => frame.time)).toEqual([0.8, 0.9])
    expect(last.audio?.start).toBe(0.8)
    expect(last.nextStart).toBeUndefined()
  })

  it('preserves transport stream track offsets and returns no phantom frames after EOF', async () => {
    const page = await media('offset.ts', { mode: 'both', start: 0.2, end: 0.7 })
    expect(page.frames.map(frame => frame.time)).toEqual([0.2, 0.3, 0.4, 0.5, 0.6])
    const pcm = page.audio!.bytes.subarray(44)
    expect(pcm.subarray(0, 24000).every(byte => !byte)).toBe(true)
    expect(pcm.subarray(33600).some(byte => byte)).toBe(true)
    expect((await media('film.mp4', { mode: 'frames', start: 4 })).frames).toEqual([])
  })

  it('reports actual source PTS for point seeks, including gaps, and crops before scaling', async () => {
    const result = await media('vfr.mkv', {
      mode: 'frames', times: [1.01, 0.3], format: 'png', crop: { x: 12, y: 12, width: 120, height: 60 }, maxEdge: 64
    })
    expect(result.frames.map(frame => [frame.requestedTime, frame.time])).toEqual([[0.3, 0.6], [1.01, 1.1]])
    for (const { bytes } of result.frames) {
      expect(bytes.toString('ascii', 1, 4)).toBe('PNG')
      expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([64, 32])
    }
  })

  it('retains rational film timing across seeks and does not invent an audio track', async () => {
    const result = await media('film.mp4', { mode: 'both', start: 1.001, limit: 2 })
    expect(result.frames.map(frame => frame.time)).toEqual([1.001, 25025 / 24000])
    expect(result.nextStart).toBe(26026 / 24000)
    expect(result.info.hasAudio).toBe(false)
    expect(result.audio).toBeUndefined()
    const page = await media('film.mp4', { mode: 'frames', start: result.nextStart, limit: 1 })
    expect(page.frames[0].time).toBe(result.nextStart)
  })

  it('samples across the full overview and paginates an explicit cadence', async () => {
    const result = await media('film.mp4', { mode: 'overview', limit: 3 })
    expect(result.frames).toHaveLength(3)
    expect(result.frames[2].time).toBeGreaterThanOrEqual(2)
    expect(result.frames[2].bytes.readUInt16BE(0)).toBe(0xffd8)
    const page = await media('film.mp4', { mode: 'frames', interval: 0.5, limit: 2, end: 2 })
    expect(page.nextStart).toBe(1)
    expect(page.frames.map(frame => frame.requestedTime)).toEqual([0, 0.5])
  })

  it.each([
    { interval: 20, end: 91, expected: [0, 20, 40, 60, 80] },
    { interval: 75, end: 91, expected: [0, 75] },
    { interval: 0.01, end: 2.5, expected: [0, 0.5, 1, 1.5, 2] },
  ])('keeps the $interval s grid and continuous sound when following the tool cursor', async ({ interval, end, expected }) => {
    const request: MediaRequest = { mode: 'both', interval, limit: 2, end }
    const times: number[] = []
    let audioEnd = 0
    for (let page = 0; page < 10; page++) {
      const result = await media('grid.mkv', request)
      times.push(...result.frames.map(frame => frame.time))
      expect(result.audio?.start).toBe(audioEnd)
      audioEnd = result.audio!.end
      if (result.nextStart === undefined) break
      const cursor = formatMediaResult(result, request).content.at(-1)
      if (cursor?.type !== 'text') throw new Error('Missing continuation')
      const fields = /start=([\d.]+), skip=0(?:, sampleAt=([\d.]+))?;/.exec(cursor.text)!
      request.start = Number(fields[1])
      if (fields[2]) request.sampleAt = Number(fields[2])
      expect(request.start).toBe(audioEnd)
      if (request.sampleAt !== undefined) expect(request.sampleAt).toBeGreaterThanOrEqual(audioEnd)
    }
    expect(times).toEqual(expected)
    expect(audioEnd).toBe(end)
  })

  it('keeps the original grid when the selected frame lands on the next audio page', async () => {
    const request: MediaRequest = { mode: 'both', interval: 14.9, end: 61 }
    const first = await media('grid.mkv', request)
    expect(first.frames.map(frame => frame.time)).toEqual([0, 15])
    expect(first.nextStart).toBe(30)
    const second = await media('grid.mkv', { ...request, start: first.nextStart, sampleAt: first.nextSampleAt })
    expect(second.frames.map(frame => frame.time)).toEqual([30, 45])
    expect(second.frames[1].requestedTime).toBeCloseTo(44.7, 9)
    expect(second.audio?.start).toBe(first.audio?.end)
    const third = await media('grid.mkv', { ...request, start: second.nextStart, sampleAt: second.nextSampleAt })
    expect(third.frames.map(frame => frame.time)).toEqual([60])
  })

  it('uses the MCP cursor for pictures but not for sound on an audio-only route', async () => {
    const request = { mode: 'both', path: 'grid.mkv', start: 30, end: 60, interval: 20, sampleAt: 40 }
    const both = await createMediaMcpServer(root, true, true).instance.callTool('read_media', request)
    expect(both).toMatchObject({ content: expect.arrayContaining([
      { type: 'text', text: 'Frame at 40.000000 s' }, { type: 'text', text: 'Audio from 30.000000 to 60.000000 s' }
    ]) })
    const sound = await createMediaMcpServer(root, false, true).instance.callTool('read_media', request)
    expect(sound).toMatchObject({ content: expect.arrayContaining([
      { type: 'text', text: expect.stringContaining('cannot see the recording') }, { type: 'text', text: 'Audio from 30.000000 to 60.000000 s' }
    ]) })
  })

  it('returns a bounded, seekable PCM WAV for audio-only media', async () => {
    const result = await media('tone.wav', { mode: 'both' })
    expect(result.info.hasVideo).toBe(false)
    expect(result.frames).toEqual([])
    expect(result.nextStart).toBe(30)
    const bytes = result.audio!.bytes
    expect(bytes.toString('ascii', 0, 4)).toBe('RIFF')
    expect(bytes.readUInt32LE(4)).toBe(bytes.length - 8)
    expect(bytes.readUInt32LE(40)).toBe(30 * 24000 * 4)
    const last = await media('tone.wav', { mode: 'audio', start: 30, end: 30.25 })
    expect(last.audio?.end).toBe(30.25)
    const beyond = await media('tone.wav', { mode: 'audio', start: 30, end: 120 })
    expect(beyond.audio?.end).toBe(31)
    expect(beyond.nextStart).toBeUndefined()
  })

  it('rejects nested local references, unsupported tracks and out-of-bounds crops', async () => {
    await expect(media('fake.mp4', { mode: 'audio' })).rejects.toThrow(/probe/)
    await expect(media('tone.wav', { mode: 'audio', audioTrack: 2 })).rejects.toThrow(/track/)
    await expect(media('film.mp4', { mode: 'frames', crop: { x: 140, y: 0, width: 40, height: 40 } })).rejects.toThrow(/outside/)
  })

  it('holds concurrency slots until cancellation settles and then releases them', async () => {
    const controller = new AbortController()
    const running = [1, 2].map(() => media('film.mp4', { mode: 'overview' }, controller.signal))
    await expect(media('film.mp4', { mode: 'info' })).rejects.toThrow(/busy/)
    controller.abort()
    for (const result of await Promise.allSettled(running)) expect(result).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } })
    expect((await media('film.mp4', { mode: 'info' })).info.hasVideo).toBe(true)
  })
})
