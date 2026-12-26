export interface MediaRequest {
  mode: 'info' | 'overview' | 'frames' | 'audio' | 'both'
  start?: number
  end?: number
  times?: number[]
  interval?: number
  sampleAt?: number
  limit?: number
  skip?: number
  maxEdge?: number
  crop?: { x: number; y: number; width: number; height: number }
  format?: 'jpeg' | 'png'
  audioTrack?: number
}

export interface MediaInfo {
  duration: number | null
  hasVideo: boolean
  hasAudio: boolean
  width?: number
  height?: number
  fps?: number
  audioTracks: number
}

export interface MediaFrame {
  time: number
  requestedTime?: number
  bytes: Buffer
  mimeType: 'image/jpeg' | 'image/png'
}

export interface MediaResult {
  info: MediaInfo
  frames: MediaFrame[]
  audio?: { start: number; end: number; bytes: Buffer; mimeType: 'audio/wav' }
  nextStart?: number
  nextSampleAt?: number
  nextSkip?: number
}

export interface MediaOptions {
  ffmpegPath: string
  signal?: AbortSignal
}
