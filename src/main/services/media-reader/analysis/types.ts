import type { MediaInfo } from '../types'

export interface MediaEvent {
  type: 'cut' | 'flash' | 'black' | 'freeze' | 'local_change' | 'sound_onset' | 'transient' | 'silence'
  time: number
  end?: number
  region?: { x: number; y: number; width: number; height: number }
  score: number
}

export interface InspectionRequest {
  start?: number
  end?: number
  analysis?: 'auto' | 'video' | 'audio'
  audioTrack?: number
}

export interface Inspection {
  info: MediaInfo
  range: { start: number; end: number }
  frames: number
  audio?: { start: number; end: number; gaps: number; peakDbfs: number; rmsDbfs: number }
  events: MediaEvent[]
  representatives: number[]
  omittedEvents: number
  nextStart?: number
}
