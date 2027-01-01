/**
 * OAuthAccountEditor - edit a signed-in (OAuth) account's own settings.
 *
 * Only what Halo owns is editable here: the display name and per-model
 * capability overrides; an account that comes with the organization sign-in
 * carries the sign-in's name instead. Credentials, endpoint and the model
 * catalog belong to the provider and are refreshed by it, so they are never
 * sent from this form.
 * Choosing a model only selects which model's settings to edit; the model in
 * use is changed from the model picker.
 */

import { useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { accountForm, AccountSelect } from './AccountForm'
import type { AISource } from '../../types'
import type { ModelCapabilityOverride } from '../../../shared/types/model-capabilities'
import { useTranslation } from '../../i18n'
import { api } from '../../api'
import { ModelConfigPanel } from './ModelConfigPanel'
import { accountSaveFailureReason } from './account-save-error'
import { groupModels, useModelGroupLabel } from '../ai-config/model-list-parts'

interface OAuthAccountEditorProps {
  source: AISource
  /** Runs after the account is saved; reloads settings and closes the editor. */
  onSaved: () => Promise<void>
  onCancel: () => void
  onSavingChange?: (saving: boolean) => void
}

export function OAuthAccountEditor({ source, onSaved, onCancel, onSavingChange }: OAuthAccountEditorProps) {
  const { t } = useTranslation()
  const groupLabel = useModelGroupLabel()
  const models = source.availableModels ?? []
  const named = source.managedBy !== 'organization'
  const [name, setName] = useState(source.name)
  const [modelId, setModelId] = useState(source.model || models[0]?.id || '')
  const [modelOverrides, setModelOverrides] = useState<Record<string, ModelCapabilityOverride>>(
    source.modelOverrides ?? {}
  )
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const [error, setError] = useState<string | null>(null)

  const catalogModel = models.find(model => model.id === modelId)
  const trimmedName = name.trim()

  const handleSave = async () => {
    if ((named && !trimmedName) || savingRef.current) return
    savingRef.current = true
    setSaving(true)
    onSavingChange?.(true)
    setError(null)
    try {
      // An empty map is sent rather than omitted: an absent field would leave
      // the stored overrides in place, so a full reset could never be saved.
      const result = await api.aiSourcesUpdateSource(source.id, named ? { name: trimmedName, modelOverrides } : { modelOverrides })
      if (!result.success) throw new Error(result.error || t('Failed to save account'))
      await onSaved()
    } catch (failure) {
      const reason = accountSaveFailureReason(failure, [source.apiKey, source.accessToken, source.refreshToken])
      console.warn(`[OAuthAccountEditor] Account save failed; the draft remains open: ${reason}`)
      setError(failure instanceof Error ? failure.message : t('Failed to save account'))
    } finally {
      savingRef.current = false
      setSaving(false)
      onSavingChange?.(false)
    }
  }

  return (
    <div className={accountForm.fields}>
      {named && <div>
        <label htmlFor="oauthAccountName" className={accountForm.label}>
          {t('Display Name')}
        </label>
        <input
          id="oauthAccountName"
          type="text"
          value={name}
          onChange={event => setName(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229) void handleSave()
          }}
          className={accountForm.input}
        />
      </div>}

      <div>
        <label htmlFor="oauthAccountModel" className={accountForm.label}>
          {t('Model to configure')}
        </label>
        {models.length > 0 || modelId ? (
          <AccountSelect id="oauthAccountModel" value={modelId} onChange={event => setModelId(event.target.value)}>
            {modelId && !catalogModel && <option value={modelId}>{modelId}</option>}
            {groupModels(models).map(section => {
              const options = section.models.map(model => (
                <option key={model.id} value={model.id}>
                  {model.name || model.id}
                </option>
              ))
              return section.group
                ? <optgroup key={section.group} label={groupLabel(section.group)}>{options}</optgroup>
                : options
            })}
          </AccountSelect>
        ) : (
          <div className="w-full px-3 py-2 bg-input border border-border rounded-lg text-sm text-muted-foreground">
            {t('No models available')}
          </div>
        )}
        <p className={accountForm.hint}>
          {t('Saving here does not switch models. To switch models, use the model picker in the chat input.')}
        </p>
      </div>

      {modelId && (
        <ModelConfigPanel
          variant="inline"
          modelId={modelId}
          overrides={modelOverrides}
          onChange={setModelOverrides}
          catalogCapability={catalogModel?.capabilities}
          catalogSupportsVision={catalogModel?.supportsVision}
        />
      )}

      {error && (
        <div role="alert" className="p-2 bg-destructive/10 border border-destructive/20 rounded-lg">
          <p className="text-sm text-destructive break-words">{error}</p>
        </div>
      )}

      <div className={accountForm.actions}>
        <button
          onClick={onCancel}
          disabled={saving}
          className={accountForm.cancel}
        >
          {t('Cancel')}
        </button>
        <button
          onClick={handleSave}
          disabled={saving || (named && !trimmedName)}
          className={accountForm.save}
        >
          {saving && <Loader2 size={16} className="animate-spin" />}
          {t('Save')}
        </button>
      </div>
    </div>
  )
}
