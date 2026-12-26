import { parentPort, workerData } from 'node:worker_threads'
import { analyzeRecording } from './timeline'
import type { InspectionRequest } from './types'

const port = parentPort!
const { path, request, ffmpegPath }: { path: string; request: InspectionRequest; ffmpegPath: string } = workerData
const controller = new AbortController()
port.once('message', () => controller.abort())
analyzeRecording(path, request, { ffmpegPath, signal: controller.signal }).then(
  result => port.postMessage({ result }),
  error => port.postMessage({ error: error instanceof Error && !('code' in error) ? error.message : 'Cannot analyze this recording.' }),
).finally(() => port.close())
