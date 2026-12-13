import type { ComponentPropsWithoutRef } from 'react'
import { ChevronDown } from 'lucide-react'

export const accountForm = {
  fields: 'space-y-4',
  label: 'mb-1 block text-sm font-medium text-muted-foreground',
  input: 'w-full min-w-0 rounded-lg border border-border bg-input px-3 py-2 text-base text-foreground focus:outline-none focus:ring-2 focus:ring-primary/30',
  hint: 'mt-1 text-xs text-muted-foreground',
  actions: 'flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:items-center sm:justify-end',
  cancel: 'min-h-11 sm:min-h-9 rounded-lg bg-secondary px-4 text-sm text-foreground hover:bg-surface-hover disabled:opacity-50',
  save: 'flex min-h-11 items-center justify-center gap-2 rounded-lg bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-50 sm:min-h-9',
}

export function AccountSelect(props: Omit<ComponentPropsWithoutRef<'select'>, 'className'>) {
  return (
    <span className="relative block min-w-0">
      <select {...props} className={`${accountForm.input} block appearance-none truncate pr-9`} />
      <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
    </span>
  )
}
