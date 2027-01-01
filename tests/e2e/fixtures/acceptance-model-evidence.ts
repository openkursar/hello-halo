import type { TestInfo } from '@playwright/test'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AcceptanceModel } from './acceptance-model'

export async function attachModelExchanges(info: TestInfo, model: AcceptanceModel, indent?: number) {
  const body = JSON.stringify({ exchanges: model.exchanges, errors: model.errors }, null, indent)
  const contentType = 'application/json'
  if (Buffer.byteLength(body) <= 16 * 1024 * 1024) {
    await info.attach('scripted-model-exchanges', { body, contentType })
    return
  }

  const { serializedEvidenceChunks } = await import('../../../scripts/acceptance/lib/evidence-chunks.mjs')
  const evidence = serializedEvidenceChunks(body, resolve(dirname(fileURLToPath(import.meta.url)), '../../..'))
  await info.attach('scripted-model-exchanges-manifest', { body: JSON.stringify(evidence.manifest), contentType })
  for (const chunk of evidence.chunks()) {
    await info.attach(`scripted-model-exchanges-part-${chunk.index}`, { body: JSON.stringify(chunk), contentType })
  }
}
