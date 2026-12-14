import { useState } from 'react'
import { Check, Plus } from 'lucide-react'
import { canShareImageKey, DEFAULT_IMAGE_MODEL, imageBaseUrl, imageChoices, selectedImageChoice, type ImageEndpoint, type ImageSettings, type ImageSettingsChange } from '../../../shared/image-sources'
import type { AISourcesConfig } from '../../../shared/types/ai-sources'
import { api } from '../../api'
import { useTranslation } from '../../i18n'
import { useConfirmDialog } from '../../hooks/useConfirmDialog'
import { accountForm, AccountSelect } from './AccountForm'

const action = 'rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-secondary hover:text-foreground'

function draftFor(revision: number, item?: ImageEndpoint) {
  const custom = item && 'apiUrl' in item ? item : undefined
  return { id: item?.id, revision, model: item?.model ?? DEFAULT_IMAGE_MODEL,
    sourceId: item && 'sourceId' in item ? item.sourceId : '', name: custom?.name ?? '',
    apiUrl: custom?.apiUrl ?? '', originalUrl: custom?.apiUrl, apiKey: '' }
}

export default function ImageSources({ config, onSaved }: { config: AISourcesConfig; onSaved: (images: ImageSettings) => void }) {
  const { t } = useTranslation()
  const { showConfirm, DialogComponent } = useConfirmDialog()
  const [draft, setDraft] = useState<ReturnType<typeof draftFor>>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const choices = imageChoices(config)
  const selected = selectedImageChoice(choices, config.images?.defaultId)
  const revision = config.images?.revision ?? 0
  const accounts = config.sources.filter(canShareImageKey)

  async function apply(change: ImageSettingsChange) {
    setBusy(true)
    setError('')
    try {
      const result = await api.changeImageSettings(change)
      if (!result.success || !result.data) throw new Error('Save rejected')
      onSaved(result.data as ImageSettings)
      setDraft(undefined)
    } catch {
      console.warn('[ImageSources] Could not save image settings; retained the draft')
      setError(t('Could not save. Check the account details or reopen image settings and try again.'))
    } finally {
      setBusy(false)
    }
  }

  async function remove(id: string, name: string) {
    if (await showConfirm({ title: t('Remove image source?'), message: t('Remove “{{name}}” from image generation? Chat accounts will stay connected.', { name }), confirmLabel: t('Remove'), cancelLabel: t('Cancel'), variant: 'danger' })) {
      await apply({ action: 'remove', id, revision })
    }
  }

  const retainKey = draft?.originalUrl && draft.originalUrl === imageBaseUrl(draft.apiUrl)
  const editor = draft && (
    <div className={`${accountForm.fields} py-2`}>
      {(accounts.length > 0 || !!draft.sourceId) && <label className="block">
        <span className={accountForm.label}>{t('OpenAI Images account')}</span>
        <AccountSelect value={draft.sourceId} onChange={event => setDraft({ ...draft, sourceId: event.target.value })}>
          <option value="">{t('New image-only account')}</option>
          {draft.sourceId && !accounts.some(item => item.id === draft.sourceId) && <option disabled value={draft.sourceId}>{t('Disconnected account')}</option>}
          {accounts.map(item => <option key={item.id} value={item.id}>{item.name} · {imageBaseUrl(item.apiUrl)}</option>)}
        </AccountSelect>
      </label>}
      {!draft.sourceId && <>
        <label className="block"><span className={accountForm.label}>{t('Name')}</span><input className={accountForm.input} maxLength={128} value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>
        <label className="block"><span className={accountForm.label}>{t('OpenAI Images base URL')}</span><input className={accountForm.input} placeholder={t('https://api.openai.com/v1')} type="url" value={draft.apiUrl} onChange={event => setDraft({ ...draft, apiUrl: event.target.value })} /></label>
        <label className="block"><span className={accountForm.label}>{t('API Key')}</span><input className={accountForm.input} autoComplete="new-password" type="password" placeholder={retainKey ? t('Leave blank to keep the current key') : undefined} value={draft.apiKey} onChange={event => setDraft({ ...draft, apiKey: event.target.value })} /></label>
      </>}
      <label className="block"><span className={accountForm.label}>{t('Image model')}</span><input className={accountForm.input} maxLength={256} value={draft.model} onChange={event => setDraft({ ...draft, model: event.target.value })} /></label>
      <div className={accountForm.actions}>
        <button type="button" className={accountForm.cancel} onClick={() => { setDraft(undefined); setError('') }}>{t('Cancel')}</button>
        <button type="button" className={accountForm.save}
          disabled={!draft.model.trim() || (draft.sourceId ? !accounts.some(item => item.id === draft.sourceId) : !draft.name.trim() || !imageBaseUrl(draft.apiUrl) || (!retainKey && !draft.apiKey.trim()))}
          onClick={() => void apply({ action: 'save', id: draft.id, revision: draft.revision, model: draft.model,
            ...(draft.sourceId ? { sourceId: draft.sourceId } : { name: draft.name, apiUrl: draft.apiUrl, apiKey: draft.apiKey }) })}>{t('Save')}</button>
      </div>
    </div>
  )
  return <>
    <fieldset disabled={busy} className="min-w-0 space-y-2">
      <p className="text-xs text-muted-foreground">{!selected && config.images?.defaultId ? t('The selected image account is unavailable. Choose another account or reconnect it.')
        : !selected && choices.length ? t('Choose which account to use for images.') : t('Images use a separate default from chat. Sign in to ChatGPT or add an OpenAI Images account.')}</p>
      {choices.map(choice => {
        const item = config.images?.endpoints.find(endpoint => endpoint.id === choice.id)
        const name = choice.name || t('Disconnected account')
        return <div key={choice.id} className="border-b border-border-soft py-2">
          <div className="flex flex-wrap items-center gap-1">
            <button type="button" disabled={!!draft || !choice.available} aria-pressed={selected?.id === choice.id}
              className="flex min-w-0 flex-1 basis-36 items-center gap-2 rounded-md p-1 text-left text-sm hover:bg-secondary"
              onClick={() => void apply({ action: 'select', id: choice.id, revision })}>
              <span className="min-w-0 flex-1"><span className="block truncate">{name}</span><span className="block truncate text-xs text-muted-foreground">{choice.model}</span></span>
              {selected?.id === choice.id && <Check size={16} className="text-primary" />}
            </button>
            {item && !draft && <>
              <button type="button" className={action} onClick={() => { setDraft(draftFor(revision, item)); setError('') }}>{t('Edit')}</button>
              <button type="button" className={action} onClick={() => void remove(item.id, name)}>{t('Remove')}</button>
            </>}
          </div>
          {draft?.id === choice.id && editor}
        </div>
      })}
      {draft?.id && !choices.some(choice => choice.id === draft.id) && editor}
      {!draft ? <button type="button" className="flex items-center gap-1 text-sm text-primary" onClick={() => { setDraft(draftFor(revision)); setError('') }}><Plus size={16} />{t('Add image source')}</button> : !draft.id && editor}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </fieldset>
    {DialogComponent}
  </>
}
