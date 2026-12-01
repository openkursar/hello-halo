/**
 * ModelDropdown — searchable model picker for the provider editor.
 *
 * Shared by the preset panel and the generic panel, where a gateway can list
 * dozens of models. A refresh in progress shows as a spinner inside the trigger
 * and never locks it: the selection is by id, so a list that arrives while it
 * is open only changes what is listed.
 */

import { useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, Loader2, Search, X } from 'lucide-react'
import type { ModelOption } from '../../types'
import { useTranslation } from '../../i18n'
import { useDismiss } from '../../hooks/useDismiss'

interface ModelDropdownProps {
  models: ModelOption[]
  value: string
  onChange: (modelId: string) => void
  /** A model list for the current key is being fetched. */
  loading?: boolean
  /** When given, models other than the selected one can be taken out of the list. */
  onRemove?: (modelId: string) => void
}

export function ModelDropdown({ models, value, onChange, loading = false, onRemove }: ModelDropdownProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)

  const close = () => {
    setOpen(false)
    setQuery('')
  }
  useDismiss(rootRef, open, close)

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) return models
    return models.filter(model => model.id.toLowerCase().includes(needle) || model.name.toLowerCase().includes(needle))
  }, [models, query])

  const select = (modelId: string) => {
    onChange(modelId)
    close()
  }

  const selected = models.find(model => model.id === value)
  const removable = onRemove !== undefined && models.length > 1

  return (
    <div
      ref={rootRef}
      className="relative"
      onKeyDown={event => {
        if (event.key !== 'Escape' || !open) return
        event.preventDefault()
        event.stopPropagation()
        close()
        triggerRef.current?.focus({ preventScroll: true })
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-busy={loading || undefined}
        onClick={() => (open ? close() : setOpen(true))}
        className="w-full flex items-center justify-between gap-2 px-3 py-2 bg-input
                 border border-border rounded-lg text-foreground
                 hover:border-primary/50 focus:outline-none focus:ring-2 focus:ring-primary/30"
      >
        <span className="truncate">{selected?.name || value || t('Select model')}</span>
        {loading
          ? <Loader2 size={18} className="shrink-0 animate-spin text-muted-foreground" aria-label={t('Loading models…')} />
          : <ChevronDown size={18} className={`shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />}
      </button>

      {open && (
        <div className="absolute z-50 mt-1 w-full max-h-60 overflow-hidden rounded-lg border border-border bg-card shadow-lg">
          <div className="p-2 border-b border-border">
            <div className="relative">
              <Search size={14} className="absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground" />
              <input
                type="text"
                value={query}
                onChange={event => setQuery(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter' && filtered.length > 0) {
                    event.preventDefault()
                    select(filtered[0].id)
                  }
                }}
                placeholder={t('Search models...')}
                autoFocus
                className="w-full pl-8 pr-3 py-1.5 text-sm bg-input border border-border
                         rounded-lg text-foreground focus:outline-none focus:ring-1 focus:ring-primary/30"
              />
            </div>
          </div>

          <div role="listbox" className="max-h-48 overflow-y-auto">
            {filtered.map(model => {
              const isSelected = model.id === value
              return (
                <div
                  key={model.id}
                  role="option"
                  aria-selected={isSelected}
                  onClick={() => select(model.id)}
                  className={`w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-secondary/80 cursor-pointer ${
                    isSelected ? 'bg-primary/10' : ''
                  }`}
                >
                  {isSelected ? (
                    <Check size={14} className="text-primary shrink-0" />
                  ) : (
                    <span className="w-[14px] shrink-0" />
                  )}
                  <div className="flex-1 min-w-0">
                    <div className="text-sm text-foreground truncate">{model.name}</div>
                    {model.name !== model.id && (
                      <div className="text-xs text-muted-foreground truncate">{model.id}</div>
                    )}
                  </div>
                  {removable && !isSelected && (
                    <button
                      type="button"
                      onClick={event => {
                        event.stopPropagation()
                        onRemove(model.id)
                      }}
                      className="p-1 text-muted-foreground hover:text-red-500 hover:bg-red-500/10 rounded transition-colors shrink-0"
                      title={t('Remove model')}
                    >
                      <X size={14} />
                    </button>
                  )}
                </div>
              )
            })}
            {filtered.length === 0 && (
              <div className="px-3 py-4 text-sm text-muted-foreground text-center">
                {t('No models found')}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
