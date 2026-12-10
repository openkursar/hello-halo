/**
 * ProviderSelector - Built-in Provider Selection Component (v2 UX)
 *
 * Searchable dropdown to select LLM provider, with configuration form.
 *
 * Shared by two surfaces (catalog, model fetch, AISource construction):
 *  - Settings (`AISourcesSection`) — add / edit any source.
 *  - First-run setup (`SetupProviderConfig`) — the preset login step's locked,
 *    API-key-only panel. The BYOK step uses `CustomApiSetupForm` instead.
 *
 * Features:
 * - Searchable dropdown with grouped providers (Recommended + All)
 * - API key input for selected provider; entering a key loads its model list
 * - Model selection with search and fetch capability
 */

import { useState, useEffect, useMemo, useRef } from 'react'
import { v4 as uuidv4 } from 'uuid'
import {
  Check, Loader2, ExternalLink, X, RefreshCw, Search
} from 'lucide-react'
import type {
  AISource,
  AISourcesConfig,
  ProviderId,
  ModelOption,
  AuthProviderConfig
} from '../../types'
import {
  getBuiltinProvider,
  isAnthropicProvider
} from '../../types'
import { resolveLocalizedText } from '../../../shared/types'
import { trimPastedValue } from '../../../shared/pasted-value'
import { sameGatewayAddress } from '../../../shared/gateway-address'
import { normalizeApiKey } from '../../../shared/api-key'
import { useTranslation, getCurrentLanguage } from '../../i18n'
import { api } from '../../api'
import { ModelConfigPanel } from './ModelConfigPanel'
import { resolveModelSelection } from './model-selection'
import type { ModelCapabilityOverride } from '../../../shared/types/model-capabilities'
import { useModelListFetch } from '../../hooks/useModelListFetch'
import { describeConnectionFailure } from '../../utils/connection-test'
import { ProviderCatalogDropdown } from '../ai-config/ProviderCatalogDropdown'
import { endpointIdentity } from '../../utils/endpoint-identity'
import { ApiKeyField } from './ApiKeyField'
import { ModelDropdown } from './ModelDropdown'
import { ResultNotice } from './ResultNotice'
import { modelsToSave, orderModels, pickModel, refusesSaving, seedModels } from './model-list'
import { defaultAccountName } from './preset-entry'

interface ProviderSelectorProps {
  aiSources: AISourcesConfig
  onSave: (source: AISource) => Promise<void>
  onCancel: () => void
  editingSourceId?: string | null
  /**
   * Preset-API provider entry. When set without `editingSourceId`, the selector
   * renders a stripped-down panel: apiKey input + model select, skipping the
   * provider dropdown and builtin editor. When editing a preset account it
   * supplies the entry's models path and preferred models. The live model list
   * comes from `useModelListFetch`.
   */
  presetProvider?: AuthProviderConfig
  variant?: 'panel' | 'inline'
}

export function ProviderSelector({
  aiSources,
  onSave,
  onCancel,
  editingSourceId,
  presetProvider,
  variant = 'panel'
}: ProviderSelectorProps) {
  const { t } = useTranslation()

  // Get the source being edited (if any)
  const editingSource = editingSourceId
    ? aiSources.sources.find(s => s.id === editingSourceId)
    : null

  // Preset-origin sources are configured via a fixed-baseUrl entry in
  // product.json (`authProviders[].preset`). They use `provider: 'custom'`
  // which has no BuiltinProvider entry, so the generic editor below would
  // render an empty config panel. We branch out to a dedicated preset editor
  // that exposes only the fields the user can safely change (apiKey + model)
  // and keeps the gateway baseUrl / apiType immutable.
  const isPresetEdit = editingSource?.isPreset === true
  // Adding a brand-new preset source (clicked from AISourcesSection list).
  const isPresetAdd = !editingSource && presetProvider !== undefined

  const sourceIdRef = useRef(editingSource?.id || '')
  if (!sourceIdRef.current) sourceIdRef.current = uuidv4()
  const saveInFlightRef = useRef(false)

  // State — seeded from `editingSource` (edit mode), `presetProvider` (preset
  // add mode), or hardcoded defaults (generic add mode), in that priority.
  const [selectedProvider, setSelectedProvider] = useState<ProviderId>(
    editingSource?.provider || (presetProvider ? 'custom' : 'openai')
  )
  // A new generic account starts from its provider's defaults in its first
  // render, so nothing typed before an effect runs can be replaced by them.
  const startingProvider = editingSource || presetProvider ? undefined : getBuiltinProvider(selectedProvider)
  const defaultsAppliedFor = useRef(selectedProvider)

  const presetEntry = presetProvider?.preset
  const preferredModels = presetEntry?.preferredModels
  // What a new preset account offers before any list has been read.
  const presetSeed = seedModels(presetEntry?.fallbackModels, preferredModels)

  const [apiKey, setApiKey] = useState(editingSource?.apiKey || '')
  // The key as the model list, the connection test and the saved account carry it.
  const enteredKey = normalizeApiKey(apiKey)
  const [apiUrl, setApiUrl] = useState(
    editingSource?.apiUrl || presetEntry?.baseUrl || startingProvider?.apiUrl || ''
  )
  const [selectedModel, setSelectedModel] = useState(
    editingSource?.model || presetSeed[0]?.id || startingProvider?.models?.[0]?.id || ''
  )
  const [customModelDraft, setCustomModelDraft] = useState('')
  const [committedCustomModelId, setCommittedCustomModelId] = useState('')
  // Separate from validationResult: that slot belongs to the connection test,
  // and the two messages would otherwise overwrite each other.
  const [customModelError, setCustomModelError] = useState<string | null>(null)
  const [showCustomModel, setShowCustomModel] = useState(false)
  const [sourceName, setSourceName] = useState(
    editingSource?.name ||
    (presetProvider ? defaultAccountName(presetProvider, getCurrentLanguage()) : '') ||
    (startingProvider ? t(startingProvider.name) : '')
  )

  const [isValidating, setIsValidating] = useState(false)
  const [validationResult, setValidationResult] = useState<{
    valid: boolean
    message?: string
    /** The gateway's own words about a failed connection test. */
    detail?: string
  } | null>(null)

  // The model list both panels show: the account's saved list, what a new
  // preset account offers before any list has been read, or what the endpoint
  // last answered.
  const [fetchedModels, setFetchedModels] = useState<ModelOption[]>(
    editingSource?.availableModels ?? (presetProvider ? presetSeed : startingProvider?.models ?? presetSeed)
  )
  const effectiveModelList: ModelOption[] = fetchedModels
  /** How many models the last answer listed; shown under the model field until the key or URL changes. */
  const [listedCount, setListedCount] = useState<number | null>(null)
  /** Whether `selectedModel` is the user's own pick (or a saved account's) rather than a default. */
  const modelChosenRef = useRef(Boolean(editingSource))
  const fetchedModelsRef = useRef(fetchedModels)
  fetchedModelsRef.current = fetchedModels
  /** Add was pressed while the list was still loading; saves once it has landed. */
  const [saveQueued, setSaveQueued] = useState(false)
  /** A queued save met a refused key: its reason shows by the button that was pressed. */
  const [refusedAtSave, setRefusedAtSave] = useState(false)

  const trimmedCustomModelId = customModelDraft.trim()
  const { configured: effectiveModelId, submitted: finalModelId } = resolveModelSelection({
    useCustomModel: showCustomModel,
    customModelDraft,
    committedCustomModelId,
    selectedModel
  })
  const catalogModel = effectiveModelList.find(m => m.id === effectiveModelId)
  const catalogCapability = catalogModel?.capabilities
  const catalogSupportsVision = catalogModel?.supportsVision

  const commitCustomModelId = () => {
    if (!trimmedCustomModelId) {
      setCustomModelError(t('Please enter a model ID'))
      return
    }
    setCommittedCustomModelId(trimmedCustomModelId)
    setCustomModelError(null)
  }

  const handleCustomModelToggle = (checked: boolean) => {
    setShowCustomModel(checked)
    setCustomModelError(null)
    setValidationResult(null)
  }

  // Rendered identically by the preset and the generic panel; kept in one place
  // so the commit rule cannot drift between them.
  const renderCustomModelInput = () => (
    <div className="space-y-1.5">
      <div className="flex flex-col gap-2 sm:flex-row">
        <input
          type="text"
          value={customModelDraft}
          onChange={(e) => {
            setCustomModelDraft(e.target.value)
            setCustomModelError(null)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commitCustomModelId()
          }}
          placeholder={t('Enter model ID')}
          className="min-w-0 flex-1 px-3 py-2 bg-input border border-border rounded-lg
                   text-foreground focus:outline-none focus:ring-2 focus:ring-primary/30"
        />
        <button
          type="button"
          onClick={commitCustomModelId}
          disabled={!trimmedCustomModelId || trimmedCustomModelId === committedCustomModelId}
          className="px-3 py-2 bg-secondary text-foreground rounded-lg hover:bg-secondary/80
                   disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
        >
          {t('Apply')}
        </button>
      </div>
      {customModelError ? (
        <p className="text-xs text-red-500">{customModelError}</p>
      ) : !effectiveModelId && trimmedCustomModelId ? (
        <p className="text-xs text-muted-foreground">
          {t('Apply the model ID to configure its capabilities.')}
        </p>
      ) : null}
    </div>
  )

  // Per-model capability overrides for this source
  const [modelOverrides, setModelOverrides] = useState<Record<string, ModelCapabilityOverride>>(
    editingSource?.modelOverrides ?? {}
  )

  // Get current provider config
  const currentProvider = useMemo(() =>
    getBuiltinProvider(selectedProvider),
    [selectedProvider]
  )

  // Update form when provider changes
  useEffect(() => {
    if (defaultsAppliedFor.current === selectedProvider) return
    defaultsAppliedFor.current = selectedProvider
    if (currentProvider && !editingSource) {
      setApiUrl(currentProvider.apiUrl)
      setSelectedModel(currentProvider.models?.[0]?.id || '')
      setSourceName(t(currentProvider.name))
      setFetchedModels(currentProvider.models ?? [])
    }
  }, [selectedProvider, currentProvider, editingSource])

  // The model list follows the entered key: entering it (or the URL, in the
  // generic panel) asks the endpoint, and the answer replaces the list.
  const resolvedApiType = editingSource?.apiType || presetEntry?.apiType || currentProvider?.apiType
  // A Claude-protocol endpoint does not answer a bearer-key model list, so it
  // is only asked when the user presses Fetch Models.
  const asksOnEntry = !isAnthropicProvider(selectedProvider) && resolvedApiType !== 'anthropic_passthrough'
  // A new account's key goes out on its own only to an address the person has
  // settled: one they entered, or a vendor's own endpoint. A prefilled default
  // (the OpenAI-compatible entry's official address) is not that.
  const [addressEntered, setAddressEntered] = useState(false)
  const destinationSettled = Boolean(editingSource || presetProvider || addressEntered || !currentProvider?.apiUrlIsDefault)

  const applyFetchedModels = (models: ModelOption[]) => {
    const ordered = orderModels(models, preferredModels, fetchedModelsRef.current)
    setFetchedModels(ordered)
    setListedCount(new Set(models.map(model => model.id)).size)
    setSelectedModel(current => pickModel({
      models: ordered,
      preferred: preferredModels,
      current,
      currentChosen: modelChosenRef.current
    }))
  }

  const modelList = useModelListFetch({
    auto: asksOnEntry && destinationSettled,
    apiKey,
    apiUrl,
    modelsPath: presetEntry?.modelsPath,
    knownAtMount: Boolean(editingSource),
    onModels: applyFetchedModels
  })

  const resetModelChoice = () => {
    modelChosenRef.current = false
    setFetchedModels([])
    setListedCount(null)
    setSelectedModel('')
    setShowCustomModel(false)
    setCustomModelDraft('')
    setCommittedCustomModelId('')
    setCustomModelError(null)
    setValidationResult(null)
  }

  // Handle provider selection
  const handleSelectProvider = (providerId: ProviderId) => {
    setSelectedProvider(providerId)
    setAddressEntered(false)
    setApiKey('')
    setSaveQueued(false)
    resetModelChoice()
  }

  // A new account's list belongs to the key and address it was read with: once
  // either changes it goes back to what a new account offers. A saved account
  // keeps its saved list until the new key's list arrives.
  const dropListOfOtherInputs = () => {
    if (editingSource) return
    const seed = presetProvider ? presetSeed : (currentProvider?.models ?? [])
    modelChosenRef.current = false
    setFetchedModels(seed)
    setSelectedModel(seed[0]?.id ?? '')
    setListedCount(null)
  }

  const handleApiKeyChange = (value: string) => {
    setApiKey(value)
    setSaveQueued(false)
    setRefusedAtSave(false)
    setListedCount(null)
    setValidationResult(null)
    if (normalizeApiKey(value) !== enteredKey) dropListOfOtherInputs()
  }

  const handleSelectModel = (modelId: string) => {
    modelChosenRef.current = true
    setSelectedModel(modelId)
  }

  /**
   * A model list and custom model belong to the endpoint they were chosen for.
   * Changing the origin resets the whole model choice; another gateway on the
   * same origin drops the list, while the same gateway written another way
   * (a trailing slash, its chat endpoint) keeps it.
   */
  const handleApiUrlChange = (value: string) => {
    setApiUrl(value)
    setAddressEntered(true)
    setSaveQueued(false)
    setRefusedAtSave(false)
    if (endpointIdentity(value) === endpointIdentity(apiUrl)) {
      if (!sameGatewayAddress(value, apiUrl)) dropListOfOtherInputs()
      return
    }
    resetModelChoice()
  }

  // Handle delete model from list
  const handleDeleteModel = (modelId: string) => {
    const newModels = fetchedModels.filter(m => m.id !== modelId)
    setFetchedModels(newModels)

    // If deleted model was selected, switch to first available
    if (selectedModel === modelId && newModels.length > 0) {
      setSelectedModel(newModels[0].id)
    }
  }

  // Fetch models from API
  const handleFetchModels = () => {
    if (!enteredKey || !trimPastedValue(apiUrl)) {
      setValidationResult({ valid: false, message: t('Please enter API Key and URL first') })
      return
    }
    setValidationResult(null)
    modelList.refresh()
  }

  const customModelGiven = showCustomModel && trimmedCustomModelId !== ''
  const savingRefused = refusesSaving({
    failureCode: modelList.failure?.code,
    addingAccount: !editingSource,
    customModelGiven
  })
  const savingRefusedNote = savingRefused ? t('Saving waits until the gateway accepts this key, unless you use a custom model ID.') : null
  const refusalAtActions = refusedAtSave && savingRefusedNote
  const keyFailureNote = refusalAtActions ? null : savingRefusedNote
  const retryModelList = () => {
    setRefusedAtSave(false)
    modelList.refresh()
  }

  // Handle save (direct save without validation)
  const handleSave = async () => {
    if (saveInFlightRef.current || isValidating) return
    if (savingRefused) {
      setRefusedAtSave(true)
      return
    }
    // The key saved is the key the model list was asked with.
    if (!enteredKey) {
      setValidationResult({ valid: false, message: t('Please enter API Key') })
      return
    }

    const finalModel = finalModelId

    if (!finalModel) {
      setValidationResult({ valid: false, message: t('Fetch the model list or enter a custom model ID first') })
      return
    }

    saveInFlightRef.current = true
    setIsValidating(true)
    setValidationResult(null)

    try {
      // A list nothing has been read into is only what the preset offers: the
      // account keeps just its model, and its refresh brings the rest.
      const seedOnly = isPresetAdd && listedCount === null && !presetEntry?.fallbackModels?.length
      const availableModels = modelsToSave({
        shown: seedOnly ? effectiveModelList.filter(model => model.id === finalModel) : effectiveModelList,
        builtin: currentProvider?.models ?? [],
        modelId: finalModel,
        typed: showCustomModel
      })

      const now = new Date().toISOString()

      // Resolve preset-specific fields. In preset-add mode we lift values from
      // `presetProvider.preset` (single source of truth). In preset-edit mode
      // they come from `editingSource`. In generic mode they fall back to the
      // builtin-provider defaults — identical to pre-preset behavior.
      const isPresetSource = Boolean(editingSource?.isPreset || presetProvider)
      const resolvedApiUrl = (isPresetSource ? apiUrl : trimPastedValue(apiUrl))
        || presetEntry?.baseUrl
        || currentProvider?.apiUrl
        || 'https://api.openai.com'
      const resolvedProvider: ProviderId = presetProvider ? 'custom' : selectedProvider

      const source: AISource = {
        id: sourceIdRef.current,
        name: sourceName || currentProvider?.name || selectedProvider,
        provider: resolvedProvider,
        authType: 'api-key',
        apiUrl: resolvedApiUrl,
        apiType: resolvedApiType,
        apiKey: enteredKey,
        model: finalModel,
        availableModels,
        createdAt: editingSource?.createdAt || now,
        updatedAt: now,
        // Only persist modelOverrides if there's at least one entry
        ...(Object.keys(modelOverrides).length > 0 ? { modelOverrides } : {}),
        // Mark preset-origin sources so the settings editor (re-open) renders
        // the preset-edit form instead of the generic builtin-provider form.
        ...(isPresetSource ? { isPreset: true as const } : {})
      }

      await onSave(source)

      setValidationResult({ valid: true, message: t('Saved') })
    } catch {
      console.warn('[ProviderSelector] Account save failed; the draft remains open')
      setValidationResult({ valid: false, message: t('Save failed') })
    } finally {
      saveInFlightRef.current = false
      setIsValidating(false)
    }
  }

  // Add was pressed while the list for the entered key was still loading: wait
  // for it, so the account is saved with a model the list has chosen.
  const requestSave = () => {
    if (modelList.fetching) {
      setSaveQueued(true)
      return
    }
    void handleSave()
  }
  useEffect(() => {
    if (!saveQueued || modelList.fetching) return
    setSaveQueued(false)
    void handleSave()
  })

  // What the model field shows while nothing can be picked from it yet, and
  // what it says about a list that just arrived. Same in both panels.
  const renderLoadingModels = () => (
    <div role="status" className="flex w-full items-center gap-2 rounded-lg border border-border bg-input px-3 py-2 text-sm text-muted-foreground">
      <Loader2 size={14} className="shrink-0 animate-spin" />
      {t('Loading models…')}
    </div>
  )
  // Stays while a list for the same inputs loads: leaving a field starts that
  // load, and a line vanishing then would move the button being clicked.
  const renderListedNote = () => {
    if (showCustomModel || modelList.failureMessage) return null
    const note = listedCount !== null
      ? t('Found ${count} models').replace('${count}', String(listedCount))
      : isPresetAdd && !enteredKey && effectiveModelList.length > 0
        ? t('Enter your key and its models load here')
        : null
    return note && <p className="mt-1.5 text-xs text-muted-foreground">{note}</p>
  }

  const renderValidationResult = () => refusalAtActions
    ? <ResultNotice valid={false} message={refusalAtActions} />
    : validationResult && <ResultNotice {...validationResult} />

  // Handle test connection (optional validation)
  const handleTestConnection = async () => {
    if (!enteredKey) {
      setValidationResult({ valid: false, message: t('Please enter API Key') })
      return
    }

    const finalModel = finalModelId
    if (!finalModel) {
      setValidationResult({ valid: false, message: t('Fetch the model list or enter a custom model ID first') })
      return
    }

    setIsValidating(true)
    setValidationResult(null)

    try {
      const validationResponse = await api.validateApi(
        enteredKey,
        trimPastedValue(apiUrl),
        (isAnthropicProvider(selectedProvider) || currentProvider?.apiType === 'anthropic_passthrough') ? 'anthropic' : 'openai',
        finalModel
      )

      if (!validationResponse.success || !validationResponse.data?.valid) {
        setValidationResult({ valid: false, ...describeConnectionFailure(validationResponse, t) })
      } else {
        const normalizedUrl = validationResponse.data.normalizedUrl || apiUrl
        if (normalizedUrl !== apiUrl) {
          setApiUrl(normalizedUrl)
        }
        setValidationResult({ valid: true, message: t('Connection successful') })
      }
    } catch (error) {
      console.error('[ProviderSelector] Test failed:', error)
      setValidationResult({ valid: false, message: t('Connection failed') })
    } finally {
      setIsValidating(false)
    }
  }

  // ── Preset-source panel (covers both ADD-from-settings and EDIT) ──────
  // Preset entries from product.json carry a fixed baseUrl + apiType. The
  // user can choose name / API key / model; everything else is locked. We
  // share one panel between the two flows to keep the UX consistent and
  // avoid duplicating the model list rendering twice.
  if (isPresetAdd || (isPresetEdit && editingSource)) {
    const headerName = editingSource?.name
      ?? (presetProvider ? resolveLocalizedText(presetProvider.displayName, getCurrentLanguage()) : '')

    const fixedApiUrl = editingSource?.apiUrl ?? presetProvider?.preset?.baseUrl ?? ''

    const description = presetProvider
      ? resolveLocalizedText(presetProvider.description, getCurrentLanguage())
      : null

    return (
      <div className="space-y-4">
        <div className={variant === 'inline' ? 'space-y-4' : 'space-y-4 p-4 bg-secondary/30 rounded-lg border border-border'}>
          {variant === 'panel' && (
            <div className="flex items-center justify-between">
              <h3 className="font-medium text-foreground">
                {t('Configure')} {headerName}
              </h3>
            </div>
          )}

          {/* Preset description (ADD mode only — gives the user context for
              this gateway). EDIT mode shows the user-defined name, which is
              already meaningful. */}
          {variant === 'panel' && description && isPresetAdd && (
            <p className="text-sm text-muted-foreground">{description}</p>
          )}

          {/* Display Name */}
          <div>
            <label className="block text-sm font-medium text-muted-foreground mb-1">
              {t('Display Name')}
            </label>
            <input
              type="text"
              value={sourceName}
              onChange={(e) => setSourceName(e.target.value)}
              placeholder={headerName}
              className="w-full px-3 py-2 bg-input border border-border rounded-lg
                       text-foreground focus:outline-none focus:ring-2 focus:ring-primary/30"
            />
          </div>

          {/* API Key (editable — key rotation in EDIT, initial key in ADD) */}
          <ApiKeyField
            value={apiKey}
            onChange={handleApiKeyChange}
            onCommit={modelList.commit}
            onPaste={modelList.commitAfterPaste}
            placeholder="••••••••••••"
            failureMessage={modelList.failureMessage}
            failureNote={keyFailureNote}
            fetching={modelList.fetching}
            onRetry={retryModelList}
          />

          {/* Docs link (ADD mode only — EDIT mode users already know the gateway) */}
          {isPresetAdd && presetProvider?.preset?.docs && (
            <button
              type="button"
              onClick={() => { void api.openExternal(presetProvider.preset!.docs!.url) }}
              className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
            >
              <ExternalLink className="w-3 h-3" />
              {presetProvider.preset.docs.label
                ? resolveLocalizedText(presetProvider.preset.docs.label, getCurrentLanguage())
                : t('Learn more')}
            </button>
          )}

          {/* API URL (read-only — fixed by the preset entry) */}
          <div>
            <label className="block text-sm font-medium text-muted-foreground mb-1">
              {t('API URL')}
            </label>
            <input
              type="text"
              value={fixedApiUrl}
              readOnly
              className="w-full px-3 py-2 bg-secondary/50 border border-border rounded-lg
                       text-muted-foreground cursor-not-allowed"
            />
            <p className="mt-1 text-xs text-muted-foreground">
              {t('Gateway URL is fixed by the preset configuration')}
            </p>
          </div>

          {/* Model select + Fetch from gateway + custom model toggle */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="block text-sm font-medium text-muted-foreground">
                {t('Model')}
              </label>
              <button
                type="button"
                onClick={handleFetchModels}
                disabled={modelList.fetching || !enteredKey}
                className="flex items-center gap-1 text-sm text-primary hover:text-primary/80 disabled:opacity-50 disabled:cursor-not-allowed"
                title={t('Fetch the latest model list from the gateway')}
              >
                {modelList.fetching ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <RefreshCw size={14} />
                )}
                {t('Fetch Models')}
              </button>
            </div>

            {/* Custom model toggle — lets users type a model id that is not
                (yet) in the gateway's /models response. The id is persisted to
                availableModels via the unshift logic in handleSave. */}
            <div className="flex items-center gap-2 mb-2">
              <input
                type="checkbox"
                id="presetCustomModel"
                checked={showCustomModel}
                onChange={(e) => handleCustomModelToggle(e.target.checked)}
                className="rounded border-border"
              />
              <label htmlFor="presetCustomModel" className="text-sm text-muted-foreground">
                {t('Use custom model ID')}
              </label>
            </div>

            {showCustomModel ? (
              renderCustomModelInput()
            ) : effectiveModelList.length > 0 ? (
              <ModelDropdown
                models={effectiveModelList}
                value={selectedModel}
                onChange={handleSelectModel}
                loading={modelList.fetching}
              />
            ) : modelList.fetching ? (
              renderLoadingModels()
            ) : (
              <div className="w-full px-3 py-2 bg-input border border-border rounded-lg text-sm text-muted-foreground">
                {enteredKey
                  ? t('No models loaded. Retry, or enter a custom model ID.')
                  : t('Enter your key and its models load here')}
              </div>
            )}

            {renderListedNote()}
          </div>

          {/* Model Configuration — context window, output tokens, vision, thinking */}
          {effectiveModelId && (
            <ModelConfigPanel
              variant={variant}
              modelId={effectiveModelId}
              overrides={modelOverrides}
              onChange={setModelOverrides}
              catalogCapability={catalogCapability}
              catalogSupportsVision={catalogSupportsVision}
            />
          )}

          {renderValidationResult()}

          {/* Actions */}
          <div className={variant === 'inline' ? 'flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:items-center sm:justify-end' : 'flex flex-col sm:flex-row gap-3 pt-2'}>
            <button
              onClick={onCancel}
              disabled={variant === 'inline' && isValidating}
              className={variant === 'inline' ? 'min-h-11 sm:min-h-9 rounded-lg bg-secondary px-4 text-sm text-foreground hover:bg-surface-hover disabled:opacity-50' : 'flex-1 px-4 py-2 bg-secondary text-muted-foreground hover:bg-secondary/80 hover:text-foreground rounded-lg transition-colors'}
            >
              {t('Cancel')}
            </button>
            <button
              onClick={requestSave}
              disabled={isValidating || saveQueued || savingRefused || !enteredKey}
              className={variant === 'inline' ? 'flex min-h-11 items-center justify-center gap-2 rounded-lg bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-50 sm:min-h-9' : 'flex-1 flex items-center justify-center gap-2 px-4 py-2 bg-primary text-primary-foreground rounded-lg hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed transition-colors'}
            >
              {(isValidating || saveQueued) && <Loader2 size={16} className="animate-spin" />}
              {isPresetAdd ? t('Add') : t('Update')}
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      {/* Provider Dropdown Selector */}
      <div>
        <label className="block text-sm font-medium text-muted-foreground mb-1.5">
          {t('Provider')}
        </label>
        <ProviderCatalogDropdown value={selectedProvider} onChange={handleSelectProvider} />
      </div>

      {/* Selected Provider Config */}
      {currentProvider && (
        <div className={variant === 'inline' ? 'space-y-4' : 'space-y-4 p-4 bg-secondary/30 rounded-lg border border-border'}>
          <div className="flex items-center justify-between">
            <h3 className="font-medium text-foreground">
              {t('Configure')} {t(currentProvider.name)}
            </h3>
            {currentProvider.website && (
              <a
                href={currentProvider.website}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-1 text-sm text-primary hover:underline"
              >
                {t('Get API Key')}
                <ExternalLink size={14} />
              </a>
            )}
          </div>

          {/* Source Name */}
          <div>
            <label className="block text-sm font-medium text-muted-foreground mb-1">
              {t('Display Name')}
            </label>
            <input
              type="text"
              value={sourceName}
              onChange={(e) => setSourceName(e.target.value)}
              placeholder={t(currentProvider.name)}
              className="w-full px-3 py-2 bg-input border border-border rounded-lg
                       text-foreground focus:outline-none focus:ring-2 focus:ring-primary/30"
            />
          </div>

          {/* API Key */}
          <ApiKeyField
            value={apiKey}
            onChange={handleApiKeyChange}
            onCommit={modelList.commit}
            onPaste={modelList.commitAfterPaste}
            placeholder="sk-..."
            failureMessage={modelList.failureMessage}
            failureNote={keyFailureNote}
            fetching={modelList.fetching}
            onRetry={retryModelList}
          />

          {/* API URL — shown for every API-key provider so users can see the
              endpoint and point it at a custom proxy / coding gateway. */}
          <div>
            <label className="block text-sm font-medium text-muted-foreground mb-1">
              {t('API URL')}
            </label>
            <input
              type="text"
              value={apiUrl}
              onChange={(e) => handleApiUrlChange(e.target.value)}
              onPaste={modelList.commitAfterPaste}
              onBlur={modelList.commit}
              onKeyDown={(e) => {
                if (e.key === 'Enter') modelList.commit()
              }}
              placeholder={currentProvider?.apiUrl || 'https://api.example.com/v1'}
              className="w-full px-3 py-2 bg-input border border-border rounded-lg
                       text-foreground focus:outline-none focus:ring-2 focus:ring-primary/30"
            />
            <p className="mt-1 text-xs text-muted-foreground">
              {t('Default official URL, modify for custom proxy')}
            </p>
          </div>

          {/* Model Selection */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="block text-sm font-medium text-muted-foreground">
                {t('Model')}
              </label>
              {effectiveModelList.length > 0 && (
                <button
                  onClick={handleFetchModels}
                  disabled={modelList.fetching || !enteredKey}
                  className="flex items-center gap-1 text-sm text-primary hover:text-primary/80 disabled:opacity-50"
                >
                  {modelList.fetching ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : (
                    <Search size={14} />
                  )}
                  {t('Fetch Models')}
                </button>
              )}
            </div>

            {/* Custom model toggle */}
            <div className="flex items-center gap-2 mb-2">
              <input
                type="checkbox"
                id="customModel"
                checked={showCustomModel}
                onChange={(e) => handleCustomModelToggle(e.target.checked)}
                className="rounded border-border"
              />
              <label htmlFor="customModel" className="text-sm text-muted-foreground">
                {t('Use custom model ID')}
              </label>
            </div>

            {showCustomModel ? (
              renderCustomModelInput()
            ) : effectiveModelList.length === 0 ? (
              // Keeps its height while loading, so leaving the key for Save does not move Save.
              <div className="rounded-lg border border-border bg-input px-3 py-3">
                {modelList.fetching ? (
                  <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
                    <Loader2 size={14} className="shrink-0 animate-spin" />
                    {t('Loading models…')}
                  </p>
                ) : (
                  <p className="text-sm text-muted-foreground">{t('No models loaded')}</p>
                )}
                <p className="mt-1 text-xs text-muted-foreground">
                  {t('Fetch the model list from this endpoint or use a custom model ID.')}
                </p>
                {!enteredKey && (
                  <p className="mt-1 text-xs text-muted-foreground">{t('Enter an API Key first.')}</p>
                )}
                <button
                  onClick={handleFetchModels}
                  disabled={modelList.fetching || !enteredKey}
                  className="mt-2 inline-flex items-center gap-1 text-sm text-primary hover:text-primary/80 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <RefreshCw size={14} />
                  {t('Fetch Models')}
                </button>
              </div>
            ) : (
              <ModelDropdown
                models={effectiveModelList}
                value={selectedModel}
                onChange={handleSelectModel}
                loading={modelList.fetching}
                onRemove={handleDeleteModel}
              />
            )}

            {renderListedNote()}
          </div>

          {/* Model Configuration — context window, output tokens, vision, thinking */}
          {effectiveModelId && (
            <ModelConfigPanel
              variant={variant}
              modelId={effectiveModelId}
              overrides={modelOverrides}
              onChange={setModelOverrides}
              catalogCapability={catalogCapability}
              catalogSupportsVision={catalogSupportsVision}
            />
          )}

          {/* Notes */}
          {currentProvider.notes && (
            <div className="text-xs text-muted-foreground p-2 bg-secondary/50 rounded-lg">
              {currentProvider.notes}
            </div>
          )}

          {renderValidationResult()}

          {/* Actions */}
          <div className={variant === 'inline' ? 'flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:items-center sm:justify-end' : 'flex gap-3 pt-2'}>
            {variant === 'inline' && (
              <button
                type="button"
                onClick={handleTestConnection}
                disabled={isValidating || !enteredKey}
                className="min-h-11 text-sm text-muted-foreground hover:text-foreground disabled:opacity-50 sm:mr-auto sm:min-h-9"
              >
                {t('Test connection')}
              </button>
            )}
            <button
              onClick={onCancel}
              disabled={variant === 'inline' && isValidating}
              className={variant === 'inline' ? 'min-h-11 sm:min-h-9 rounded-lg bg-secondary px-4 text-sm text-foreground hover:bg-surface-hover disabled:opacity-50' : 'flex-1 px-4 py-2 bg-secondary text-muted-foreground hover:bg-secondary/80 hover:text-foreground rounded-lg transition-colors'}
            >
              {t('Cancel')}
            </button>
            <button
              onClick={requestSave}
              disabled={isValidating || saveQueued || savingRefused || !enteredKey}
              className={variant === 'inline' ? 'flex min-h-11 items-center justify-center gap-2 rounded-lg bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-50 sm:min-h-9' : 'flex-1 flex items-center justify-center gap-2 px-4 py-2 bg-primary text-primary-foreground rounded-lg hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed transition-colors'}
            >
              {(isValidating || saveQueued) && <Loader2 size={16} className="animate-spin" />}
              {editingSource ? t('Update') : t('Save')}
            </button>
          </div>
          {/* Test connection link */}
          {variant === 'panel' && <div className="flex justify-end pt-1">
            <button
              onClick={handleTestConnection}
              disabled={isValidating || !enteredKey}
              className="text-xs text-muted-foreground hover:text-foreground transition-colors disabled:opacity-50"
            >
              {t('Test connection')}
            </button>
          </div>}
        </div>
      )}
    </div>
  )
}
