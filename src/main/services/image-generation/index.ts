import type { ImageAttachment } from '../../../shared/types/image-attachment'

export interface ImageToolScope {
  workDir: string
  getImages?: () => readonly ImageAttachment[]
}

export { runImageRequest } from './request'
