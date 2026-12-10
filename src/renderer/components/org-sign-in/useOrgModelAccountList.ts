import { useEffect, useState } from 'react'
import type { AISource } from '../../../shared/types/ai-sources'
import { api } from '../../api'
import { useTranslation } from '../../i18n'
import { useOrgSignInStore } from '../../stores/org-sign-in.store'
import type { OrgModelAccountList } from './OrgCapabilityList'
import { orgModelAccountRows } from './org-sign-in-view'

/**
 * The sign-in's model accounts with the retry a not-connected one offers, the
 * same in the settings card and the composer popover.
 */
export function useOrgModelAccountList(organizationSources: AISource[], busy = false): OrgModelAccountList {
  const { t } = useTranslation()
  const state = useOrgSignInStore(s => s.state)
  const [connecting, setConnecting] = useState<string | null>(null)
  const [error, setError] = useState<{ aiSourceType: string; message: string } | null>(null)
  const rows = orgModelAccountRows(state, organizationSources)
  // A failure is dropped once its account is no longer not connected, so it never resurfaces later.
  const failedStatus = error && rows.find(row => row.aiSourceType === error.aiSourceType)?.status
  useEffect(() => {
    if (error && failedStatus !== 'not-connected') setError(null)
  }, [error, failedStatus])

  const connect = async (aiSourceType: string) => {
    const row = rows.find(item => item.aiSourceType === aiSourceType)
    if (!row || connecting) return
    setConnecting(aiSourceType)
    setError(null)
    try {
      const result = await api.aiSourcesConnectOrganizationAccount(aiSourceType)
      // A connected account arrives through the catalog-changed event.
      if (result.success) return
      console.warn(`[OrgSignIn] Organization model account not connected: provider=${aiSourceType} ${result.error ?? ''}`)
    } catch (failure) {
      console.warn(`[OrgSignIn] Organization model account not connected: provider=${aiSourceType}`, failure)
    } finally {
      setConnecting(null)
    }
    setError({ aiSourceType, message: t('Could not connect {{label}}. Please try again later.', { label: row.label }) })
  }

  return {
    rows,
    onRetry: aiSourceType => void connect(aiSourceType),
    retrying: connecting,
    disabled: busy || !!state?.signingIn,
    error,
  }
}
