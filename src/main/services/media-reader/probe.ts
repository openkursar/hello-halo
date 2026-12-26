import type { Decode } from './ffmpeg'
import type { MediaInfo } from './types'

export interface Source {
  info: MediaInfo
  origin: number
  preroll: number
}

export async function probe(decode: Decode): Promise<Source> {
  const { log } = await decode({
    probe: true, maxBytes: 0,
    output: ['-map', '0:V:0?', '-map', '0:a:0?', '-t', '0', '-c', 'copy', '-f', 'null']
  })
  const input = log.split(/^Stream mapping:|^Output #/m, 1)[0]
  const duration = /^  Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/m.exec(input)
  const streams = input.split(/^[ \t]*Stream #0:\d+(?:\[.*?\])?(?:\([^\n]*?\))?: /m).slice(1)
  const video = streams.find(stream => stream.startsWith('Video:') && !stream.split('\n', 1)[0].includes('(attached pic)'))
  const audioTracks = streams.filter(stream => stream.startsWith('Audio:')).length
  const info: MediaInfo = {
    duration: duration ? Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]) : null,
    hasVideo: !!video, hasAudio: audioTracks > 0, audioTracks
  }
  if (video) {
    const description = video.split('\n', 1)[0]
    const size = /, (\d+)x(\d+)\b/.exec(description)
    const fps = /, ([\d.]+) fps\b/.exec(description)
    const rotation = Number(/rotation of (-?[\d.]+)/.exec(video)?.[1] ?? 0)
    if (size) {
      const transpose = Math.abs(rotation) % 180 === 90
      info.width = Number(size[transpose ? 2 : 1])
      info.height = Number(size[transpose ? 1 : 2])
    }
    if (fps) info.fps = Number(fps[1])
  }
  if (!video && !audioTracks) throw new Error('No playable video or audio track found.')
  // FFmpeg's start_at_zero can rebase each mapped transport stream independently.
  const origin = Number(/^  Duration: .+?, start: (-?\d+(?:\.\d+)?)/m.exec(input)?.[1] ?? 0)
  if (/^Input #0, matroska,webm,/m.test(input) && info.duration && origin > 0 && info.duration > origin) {
    info.duration -= origin
  }
  return { info, origin, preroll: /^Input #0, (?:mpegts|mpeg),/m.test(input) ? 5 : 0.25 }
}
