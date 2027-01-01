/**
 * calendar_list — List calendar events within a date range.
 */

import { z } from 'zod'
import { tool } from '../../agent/resolved-sdk'
import { calendarDayUTC } from '../caldav-client'
import type { Mailboxes } from '../mailboxes'
import { accountParam, failureResult, textResult } from '../helpers'

export function createCalendarListTool(mail: Mailboxes) {
  return tool(
    'calendar_list',
    "List calendar events within a date range. Returns event details including title, time, location, and attendees.\n\n" +
    "Use this to check the user's schedule, find upcoming meetings, or review past events.\n" +
    'When delete_scope is "entire_series", deleting that UID deletes the entire series. A single result does not imply single-occurrence deletion.\n' +
    'Defaults to the next 7 days if no dates specified.\n\n' +
    'Example: { "start_date": "2026-04-14", "end_date": "2026-04-21" }',
    {
      account: accountParam(),
      start_date: z.string().optional().describe(
        'Start of date range. Format: "YYYY-MM-DD". Defaults to today.'
      ),
      end_date: z.string().optional().describe(
        'End of date range. Format: "YYYY-MM-DD". Defaults to start_date + 7 days.'
      ),
      limit: z.number().optional().describe(
        'Maximum number of events to return. Range: 1-100. Default: 20. Events are sorted by start time.'
      ),
    },
    async (input) => {
      try {
        const { caldav } = await mail.select(input.account, 'calendar')
        const startDate = input.start_date || new Date().toISOString().slice(0, 10)
        const endDate = input.end_date || calendarDayUTC(startDate, 7).toISOString().slice(0, 10)

        const limit = Math.max(1, Math.min(100, input.limit ?? 20))
        const { events, hasMore, incomplete } = await caldav.listEvents(startDate, endDate, limit)

        return textResult(JSON.stringify({
          events,
          count: events.length,
          ...(hasMore ? { has_more: true } : {}),
          ...(incomplete ? { warning: 'Incomplete calendar results: some events could not be resolved. Check the original calendar.' } : {}),
          range: { start: startDate, end: endDate },
        }, null, 2))
      } catch (err) {
        return failureResult('Failed to list calendar events', err)
      }
    }
  )
}
