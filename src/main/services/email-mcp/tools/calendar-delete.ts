/**
 * calendar_delete — Delete a calendar event by its UID.
 */

import { z } from 'zod'
import { tool } from '../../agent/resolved-sdk'
import type { Mailboxes } from '../mailboxes'
import { accountParam, failureResult, textResult } from '../helpers'

export function createCalendarDeleteTool(mail: Mailboxes) {
  return tool(
    'calendar_delete',
    'Delete a calendar event by its UID. Use this when the user wants to cancel or remove an event.\n\n' +
    'IMPORTANT: This is a destructive action — the event will be removed immediately from the calendar.\n' +
    'Get the event UID from calendar_list results. Confirm with the user before deleting.\n' +
    'For a recurring meeting (delete_scope: "entire_series"), state that deleting the UID removes the entire series and obtain consent for the whole series. Consent to cancel one occurrence is not sufficient.\n\n' +
    'Example: { "uid": "9aed7014-53e5-4681-9e46-7287871f32c4" }',
    {
      account: accountParam(),
      uid: z.string().describe(
        'The event UID from calendar_list results. Example: "9aed7014-53e5-4681-9e46-7287871f32c4"'
      ),
    },
    async (input) => {
      try {
        const { caldav } = await mail.select(input.account, 'calendar')
        await caldav.deleteEvent(input.uid)
        return textResult(JSON.stringify({
          success: true,
          deleted_uid: input.uid,
        }, null, 2))
      } catch (err) {
        return failureResult('Failed to delete calendar event', err)
      }
    }
  )
}
