import { Worker } from 'node:worker_threads'
import { withMediaSlot } from './reader'
import type { MediaOptions } from './types'
import type { Inspection, InspectionRequest } from './analysis/types'

interface WorkerReply {
  result?: Inspection
  error?: string
}

/** The slot remains occupied until the worker has reaped the decoder and exited. */
export function inspectMedia(path: string, request: InspectionRequest, options: MediaOptions & { workerPath: string }): Promise<Inspection> {
  const { signal, workerPath, ffmpegPath } = options
  return withMediaSlot(signal, () => new Promise<Inspection>((resolve, reject) => {
    const worker = new Worker(workerPath, {
      workerData: { path, request, ffmpegPath },
      execArgv: [], env: { SystemRoot: process.env.SystemRoot },
      resourceLimits: { maxOldGenerationSizeMb: 64 },
    })
    let response: WorkerReply | undefined
    let failure: Error | undefined
    const stop = () => worker.postMessage('cancel')
    signal?.addEventListener('abort', stop, { once: true })
    const deadline = setTimeout(() => {
      failure = new Error('Inspection timed out. Select a shorter range.')
      stop()
    }, 48_000)
    worker.once('message', (reply: WorkerReply) => { response = reply })
    worker.once('error', () => { failure = new Error('Media inspection worker failed.') })
    worker.once('exit', code => {
      clearTimeout(deadline)
      signal?.removeEventListener('abort', stop)
      if (signal?.aborted) reject(signal.reason)
      else if (failure) reject(failure)
      else if (code || !response?.result) reject(new Error(response?.error ?? 'Media inspection ended without a result.'))
      else resolve(response.result)
    })
  }))
}
