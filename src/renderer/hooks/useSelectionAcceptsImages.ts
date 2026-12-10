/**
 * Whether the account's model or group a stored selection runs on takes images
 * as they are — the answer the sender acts on. When it does not, images reach
 * the model as text read with on-device OCR.
 */

import { useMemo } from 'react'
import { useAppStore } from '../stores/app.store'
import { selectionAcceptsImages } from '../../shared/ai-groups'
import type { StoredModelSelection } from '../types'

export function useSelectionAcceptsImages(selection: StoredModelSelection | null | undefined): boolean {
  const aiSources = useAppStore(state => state.config?.aiSources)
  const modelSourceId = selection?.modelSourceId
  const modelId = selection?.modelId
  return useMemo(
    () => aiSources?.version !== 2 || selectionAcceptsImages(aiSources, { modelSourceId, modelId }),
    [aiSources, modelSourceId, modelId]
  )
}
