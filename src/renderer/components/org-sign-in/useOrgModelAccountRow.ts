import { useState } from 'react'
import type { AISource } from '../../../shared/types/ai-sources'
import { api } from '../../api'
import { isElectron } from '../../api/transport'
import { useTranslation } from '../../i18n'
import { useOrgSignInStore } from '../../stores/org-sign-in.store'
import { orgModelAccountRow, type OrgModelAccountRow } from './org-sign-in-view'

export type OrgModelAccountRowView = OrgModelAccountRow & { onRetry: () => void; retrying: boolean; disabled: boolean; error: string | null }

/** The sign-in's model account row with its retry, the same in the settings card and the composer popover. */
export function useOrgModelAccountRow(account: AISource | undefined, busy = false): OrgModelAccountRowView | undefined {
  const { t } = useTranslation()
  const state = useOrgSignInStore(s => s.state)
  const signIn = useOrgSignInStore(s => s.signIn)
  const [connecting, setConnecting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const row = orgModelAccountRow(state, account, isElectron())
  if (!row) return undefined

  const retry = async () => {
    if (row.retry === 'sign-in') {
      void signIn()
      return
    }
    setConnecting(true)
    setError(null)
    try {
      const result = await api.aiSourcesConnectOrganizationAccount(row.aiSourceType)
      // The saved account arrives through the sources-changed event.
      if (!result.success) throw new Error(result.error || 'Sign-in failed')
    } catch (failure) {
      console.warn('[OrgSignIn] Could not connect the organization model account', failure)
      setError(t('Could not connect {{label}}. Please try again later.', { label: row.label }))
    } finally {
      setConnecting(false)
    }
  }

  return { ...row, onRetry: () => void retry(), retrying: connecting, disabled: busy || connecting || !!state?.signingIn, error }
}
