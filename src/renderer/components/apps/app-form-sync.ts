/**
 * AppConfigPanel user-config form state — syncs from `app.userConfig` by VALUE
 * (serialized key) rather than object identity, so an override-only refresh
 * (e.g. toggling observability in this panel, which refreshes the whole app
 * record in apps.store) replaces `app` with a new object without resetting
 * unsaved form/name edits. Real `userConfig` changes or switching `app.id`
 * still sync normally.
 */

import { useEffect, useState } from 'react'

export function userConfigKeyOf(userConfig: Record<string, unknown> | undefined): string {
  return JSON.stringify(userConfig ?? {})
}

export function useAppFormValues(appId: string, userConfig: Record<string, unknown> | undefined) {
  const [formValues, setFormValues] = useState<Record<string, unknown>>(() => ({ ...(userConfig ?? {}) }))
  const key = userConfigKeyOf(userConfig)
  useEffect(() => {
    setFormValues({ ...(userConfig ?? {}) })
    // Value-based key: object-reference-only changes never re-run this effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appId, key])
  return { formValues, setFormValues }
}
