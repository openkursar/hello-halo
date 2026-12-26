import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { scanMedia } from '../../../../src/main/services/media-reader/analysis/scan'
import { readMedia, withMediaSlot } from '../../../../src/main/services/media-reader/reader'

const generator = process.env.HALO_TEST_MEDIA_GENERATOR ?? (process.env.PATH ?? '').split(delimiter)
  .map(dir => join(dir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')).find(path => existsSync(path)) ?? 'ffmpeg'
const ffmpegPath = process.env.HALO_TEST_MEDIA_DECODER ?? generator
const version = spawnSync(generator, ['-version'], { encoding: 'utf8' }).stdout
const available = !!version && (!!process.env.HALO_TEST_MEDIA_DECODER || Number(/ffmpeg version (\d+)/.exec(version)?.[1]) >= 7)
const request = { start: 0, end: 2, audio: true, video: true }
const sink = { info() {}, frame() {}, samples() {} }

it('shares both host slots with ordinary reads and releases them after rejection', async () => {
  await withMediaSlot(undefined, () => withMediaSlot(undefined, async () => {
    await expect(readMedia('relative', { mode: 'info' }, { ffmpegPath })).rejects.toThrow(/busy/)
  }))
  await expect(withMediaSlot(undefined, async () => { throw new Error('worker failed') })).rejects.toThrow(/worker failed/)
  await expect(withMediaSlot(undefined, () => withMediaSlot(undefined, async () => 1))).resolves.toBe(1)
})

it('rejects invalid ranges, track interpolation and remote paths before launch', async () => {
  for (const values of [{ start: NaN }, { end: Infinity }, { start: 2 }, { audioTrack: -1 }, { audioTrack: '0:0' }]) {
    await expect(scanMedia('relative', { ...request, ...values } as typeof request, { ffmpegPath }, sink)).rejects.toThrow(/Invalid/)
  }
  await expect(scanMedia('https://example.invalid', request, { ffmpegPath }, sink)).rejects.toThrow(/local/)
})

describe.skipIf(!available)('streamed media analysis with synthetic sources', () => {
  let root: string
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'halo-scan-'))
    function generate(file: string, ...args: string[]) {
      const result = spawnSync(generator, ['-loglevel', 'error', ...args, join(root, file)])
      if (result.status !== 0) throw new Error(result.stderr.toString())
    }
    generate('gap.mkv', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10:d=2', '-itsoffset', '0.5',
      '-f', 'lavfi', '-i', 'sine=d=1:sample_rate=24000', '-vf', "select='not(between(n,3,5))'",
      '-fps_mode', 'passthrough', '-c:v', 'mpeg4', '-c:a', 'pcm_s16le')
    generate('dense.mp4', '-f', 'lavfi', '-i', 'color=white:size=32x32:rate=60000/1001:d=69', '-c:v', 'mpeg4')
    generate('hole.mkv', '-f', 'lavfi', '-i', 'sine=d=1:sample_rate=16000',
      '-af', "asetpts='PTS+gte(N,8192)*8000'", '-c:a', 'pcm_s16le')
    generate('tone.wav', '-f', 'lavfi', '-i', 'sine=d=91:sample_rate=48000', '-c:a', 'pcm_s16le')
  })
  afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }) })

  it('delivers info first, VFR timestamps and a delayed track on one timeline', async () => {
    let initialized = false
    const times: number[] = []
    let first: number | undefined
    let samples = 0
    const result = await scanMedia(join(root, 'gap.mkv'), { ...request, end: 1 }, { ffmpegPath }, {
      info(info) { initialized = info.hasAudio && info.hasVideo },
      frame(time, gray) {
        expect(initialized).toBe(true)
        expect(gray.length).toBe(160 * 90)
        times.push(time)
      },
      samples(time, pcm) {
        first ??= time
        expect(pcm.length % 4).toBe(0)
        samples += pcm.length / 4
      }
    })
    expect(times).toEqual([0, 0.1, 0.2, 0.6, 0.7, 0.8, 0.9])
    expect(first).toBe(0.5)
    expect(samples).toBe(8000)
    expect(result).toMatchObject({ end: 1, audioEnd: 1, frames: 7, more: false })
  })

  it('resumes at the exact rational timestamp after frame 4096 without sampling or repeating', async () => {
    const times: number[] = []
    const page = (start: number) => scanMedia(join(root, 'dense.mp4'), { ...request, start, end: 69 }, { ffmpegPath }, {
      ...sink, frame(time, gray) {
        if (gray.length !== 14400 || gray[0] < 230) throw new Error('Invalid grayscale output')
        times.push(time)
      }
    })
    const first = await page(0)
    expect(first).toMatchObject({ frames: 4096, end: 4096 * 1001 / 60000, more: true })
    expect((await page(first.end)).more).toBe(false)
    expect(times).toEqual(Array.from({ length: Math.ceil(69 * 60000 / 1001) }, (_, i) => i * 1001 / 60000))
  })

  it('preserves an internal audio gap instead of creating silent samples', async () => {
    let count = 0
    const result = await scanMedia(join(root, 'hole.mkv'), request, { ffmpegPath }, {
      ...sink, samples(time, pcm) {
        expect(time).toBe((count + (count >= 8192 ? 8000 : 0)) / 16000)
        count += pcm.length / 4
      }
    })
    expect(count).toBe(16000)
    expect(result.audioEnd).toBe(1.5)
  })

  it('limits audio-only pages to 90 seconds and resumes on the next sample', async () => {
    let count = 0
    const page = (start: number) => scanMedia(join(root, 'tone.wav'), { ...request, start, end: 91 }, { ffmpegPath }, {
      ...sink, samples(time, pcm) {
        if (time !== count / 16000) throw new Error(`Unexpected timestamp ${time} at sample ${count}`)
        count += pcm.length / 4
      }
    })
    expect(await page(0)).toMatchObject({ end: 90, audioEnd: 90, frames: 0, more: true })
    expect(await page(90)).toMatchObject({ end: 91, audioEnd: 91, more: false })
    expect(count).toBe(91 * 16000)
  })

  it('stops callbacks immediately on cancellation or sink failure', async () => {
    const controller = new AbortController()
    let calls = 0
    await expect(scanMedia(join(root, 'dense.mp4'), request, { ffmpegPath, signal: controller.signal }, {
      ...sink, frame() { calls++; controller.abort() }
    })).rejects.toMatchObject({ name: 'AbortError' })
    expect(calls).toBe(1)
    await expect(scanMedia(join(root, 'dense.mp4'), request, { ffmpegPath }, {
      ...sink, frame() { throw new Error('sink failed') }
    })).rejects.toThrow('sink failed')
  })

  it('rejects a file modified during the last decode', async () => {
    const path = join(root, 'gap.mkv')
    await expect(scanMedia(path, { ...request, audio: false }, { ffmpegPath }, {
      ...sink, frame(time) { if (time === 0) appendFileSync(path, 'changed') }
    })).rejects.toThrow(/changed/)
  })
})
