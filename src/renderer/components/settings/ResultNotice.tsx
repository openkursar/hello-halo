import { Check, X } from 'lucide-react'

interface ResultNoticeProps {
  valid: boolean
  message?: string
  /** The gateway's own words; left out when they only repeat the message. */
  detail?: string
}

/** The outcome of a save or a connection test at the foot of the provider form. */
export function ResultNotice({ valid, message, detail }: ResultNoticeProps) {
  const Icon = valid ? Check : X
  return (
    <div role={valid ? 'status' : 'alert'} className={`flex items-start gap-2 p-2 rounded-lg ${
      valid ? 'bg-green-500/10 text-green-600' : 'bg-red-500/10 text-red-600'
    }`}>
      <Icon size={16} className="mt-0.5 shrink-0" />
      <div className="min-w-0">
        <p className="text-sm break-words">{message}</p>
        {detail && detail.trim() !== message?.trim() && (
          <p className="mt-0.5 text-xs opacity-80 break-words select-text">{detail}</p>
        )}
      </div>
    </div>
  )
}
