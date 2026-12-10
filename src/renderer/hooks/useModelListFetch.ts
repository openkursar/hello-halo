/**
 * useModelListFetch — loads an API-key account's model list when its key is
 * entered, for the preset and the generic provider forms alike.
 *
 * The rules (what counts as an entry, no repeat for unchanged inputs, newer
 * request wins, a late answer never lands on other inputs) live in
 * `createModelListFetcher`; this hook binds them to a form. The form owns the
 * list and the selected model: it receives the fetched list through `onModels`.
 *
 * With `auto: false` an entry asks nothing; only `refresh` does.
 */

import { useEffect, useReducer, useRef } from 'react'
import type { ModelOption } from '../types'
import { api } from '../api'
import { useTranslation } from '../i18n'
import { describeModelListFailure } from '../utils/model-list-failure'
import { createModelListFetcher, type ModelListFailure, type ModelListFetcher } from '../utils/model-list-fetcher'

interface UseModelListFetchParams {
  /** Whether finishing an entry asks the endpoint. False where it would not understand the request. */
  auto: boolean
  apiKey: string
  apiUrl: string
  /** The preset's models path; the main process derives one from the URL when absent. */
  modelsPath?: string
  /** The inputs the form opens with already have their list (a saved account). */
  knownAtMount?: boolean
  /** Receives the fetched list, only while the key and URL it was asked for are still entered. */
  onModels: (models: ModelOption[]) => void
}

interface UseModelListFetchResult {
  /** A list for the entered key is being fetched. */
  fetching: boolean
  /** The endpoint's refusal for the entered key, with its own words. */
  failureMessage: string | null
  /** What failed for the entered key, for callers that decide on it. */
  failure: ModelListFailure | null
  /** The user finished entering the key or URL (left the field, pressed Enter). */
  commit: () => void
  /** The user pasted into a field: commit once the pasted value is in. */
  commitAfterPaste: () => void
  /** The user asked again: fetch even though these inputs were answered. */
  refresh: () => void
}

export function useModelListFetch(params: UseModelListFetchParams): UseModelListFetchResult {
  const { auto, apiKey, apiUrl, modelsPath, knownAtMount = false, onModels } = params
  const { t } = useTranslation()
  const [, rerender] = useReducer((count: number) => count + 1, 0)
  const onModelsRef = useRef(onModels)
  onModelsRef.current = onModels
  const autoRef = useRef(auto)
  autoRef.current = auto

  const fetcherRef = useRef<ModelListFetcher | null>(null)
  const pasteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  if (!fetcherRef.current) {
    const fetcher = createModelListFetcher({
      fetchModels: (key, url, path) => api.fetchModels(key, url, path),
      onModels: models => onModelsRef.current(models),
      onChange: rerender,
      onFailure: failure => console.warn(`[ModelListFetch] Model list request failed code=${failure.code ?? 'unknown'}`)
    })
    if (knownAtMount) fetcher.markKnown({ apiKey, apiUrl, modelsPath })
    fetcherRef.current = fetcher
  }
  const fetcher = fetcherRef.current
  fetcher.setInputs({ apiKey, apiUrl, modelsPath })

  useEffect(() => () => {
    if (pasteTimerRef.current) clearTimeout(pasteTimerRef.current)
    fetcher.dispose()
  }, [fetcher])

  const view = fetcher.view()
  const failureMessage = view.failure ? describeModelListFailure(view.failure, t) : null

  return {
    fetching: view.fetching,
    failureMessage,
    failure: view.failure,
    commit: () => { if (auto) fetcher.commit() },
    // The pasted text reaches the form's state after the paste event itself.
    commitAfterPaste: () => {
      if (pasteTimerRef.current) clearTimeout(pasteTimerRef.current)
      pasteTimerRef.current = setTimeout(() => {
        pasteTimerRef.current = null
        if (autoRef.current) fetcher.commit()
      }, 0)
    },
    refresh: () => fetcher.refresh()
  }
}
