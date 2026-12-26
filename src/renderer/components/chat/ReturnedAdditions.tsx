import { useState } from 'react'
import { getServerUrl } from '../../api/transport'
import { useTranslation } from '../../i18n'
import { useReturnedInputs, removeReturnedInput, type ReturnedInput } from '../../stores/returned-inputs.store'

export function ReturnedAdditions({ conversationId, restore }: {
  conversationId: string
  restore: (item: ReturnedInput) => boolean
}) {
  const { t } = useTranslation()
  const [occupied, setOccupied] = useState<number>()
  const inputs = useReturnedInputs()
  if (!inputs.length) return null
  const server = getServerUrl()
  const visible = inputs.filter(item => item.conversationId === conversationId && item.server === server)
  if (!visible.length) return null
  return (
    <div className="mb-2 max-h-32 space-y-1 overflow-y-auto rounded-xl border border-border-soft bg-card px-3 py-1.5 text-xs">
      {visible.map(item => (
        <div key={item.id} className="flex items-center gap-2">
          <div className="min-w-0 flex-1 text-muted-foreground">
            <div className="line-clamp-2 whitespace-pre-wrap break-words">
              {item.images.length > 0 && <span className="mr-2">{t('Image')} × {item.images.length}</span>}
              {item.references.length > 0 && <span className="mr-2">{t('References')} × {item.references.length}</span>}
              {item.content}
            </div>
            {occupied === item.id && <div role="status" className="mt-1 text-halo-warning">{t('Finish your current draft before restoring this message.')}</div>}
          </div>
          <button type="button" className="min-h-8 shrink-0 rounded-md px-2 text-primary hover:bg-secondary focus-visible:ring-2 focus-visible:ring-primary" onClick={() => {
            if (item.server !== getServerUrl() || !restore(item)) return setOccupied(item.id)
            removeReturnedInput(item)
            setOccupied(undefined)
          }}>{t('Restore')}</button>
        </div>
      ))}
    </div>
  )
}
