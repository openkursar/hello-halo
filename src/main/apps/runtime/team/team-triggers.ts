/**
 * Team trigger wiring. A team is triggerable the same ways a single digital
 * human is: 'schedule' triggers become kind='team' scheduler jobs; 'webhook' |
 * 'file' | 'wecom' triggers become EventRouter subscriptions (the same
 * multi-subscriber path the app runtime uses). Both converge on runTeam().
 *
 * Overlapping runs are guarded by the team's live run epoch, checked both in the
 * scheduler due handler and in each event subscription before runTeam().
 */

import { randomUUID } from 'node:crypto'
import type { SchedulerService, Schedule, SchedulerJob, RunOutcome } from '../../../platform/scheduler'
import { observeUsageFact } from '../../../services/usage'
import type { TeamStore } from '../../team'
import type { TeamTrigger, TeamTriggerConfig, TeamScheduleConfig, TeamRunTrigger } from '../../../../shared/apps/team-types'
import type { EventRouter, Unsubscribe } from '../event-router'
import type { AutomationEvent } from '../event-types'
import { sourceConfigToEventFilter } from '../event-filter-mapping'

const LOG_TAG = '[TeamTriggers]'

export const TEAM_JOB_KIND = 'team'

function jobId(teamId: string, triggerId: string): string {
  return `team:${teamId}:${triggerId}`
}

function toSchedule(config: TeamTriggerConfig | Record<string, unknown>): Schedule | null {
  // Only ever called for a 'schedule' trigger, so the schedule-shaped read of
  // the config is safe; the parameter is as wide as TeamTrigger.config itself.
  const cfg = config as TeamScheduleConfig
  if (cfg.cron && cfg.cron.trim()) return { kind: 'cron', cron: cfg.cron.trim() }
  if (cfg.every && cfg.every.trim()) return { kind: 'every', every: cfg.every.trim() }
  return null
}

export interface TeamTriggerSchedulerDeps {
  scheduler: SchedulerService
  store: TeamStore
  /** Routes 'webhook' | 'file' | 'wecom' triggers; the event-kind counterpart of scheduler. */
  eventRouter: EventRouter
  runTeam: (teamId: string, trigger: TeamRunTrigger) => Promise<unknown>
  /**
   * The run epoch the team is executing right now, or null — the reentrancy
   * guard both trigger kinds ask before starting a run. Deliberately not
   * `team.currentEpochId`: that pointer survives a crash, and a team that reads
   * "already running" forever stops being triggered at all.
   */
  activeRunEpochId: (teamId: string) => string | null
  /**
   * Hold the team's space file watcher while a 'file' trigger is subscribed.
   * Watchers are reference-counted; without a hold, file events only flow while
   * the user happens to have that space open.
   */
  fileWatch?: {
    retain(spaceId: string, holder: string): void
    release(spaceId: string, holder: string): void
  }
}

export interface TeamTriggerScheduler {
  registerHandler(): void
  rehydrate(): void
  syncTeam(teamId: string): void
  removeTeam(teamId: string): void
}

export function createTeamTriggerScheduler(deps: TeamTriggerSchedulerDeps): TeamTriggerScheduler {
  const { scheduler, store, eventRouter, runTeam, activeRunEpochId } = deps

  function skip(teamId: string, trigger: 'schedule' | 'event' | 'file' | 'webhook' | 'im_message', reasonCode: string, team?: NonNullable<ReturnType<TeamStore['getTeamById']>>) {
    observeUsageFact({ kind: 'trigger', eventId: `team-trigger:${randomUUID()}`,
      context: { workKind: 'team', trigger, initiator: 'system', channel: trigger === 'webhook' ? 'http' : trigger === 'im_message' ? 'im' : 'internal',
        team: { key: teamId, name: team?.name }, workspace: team?.owningSpaceId ? { key: team.owningSpaceId } : undefined },
      payload: { trigger, decision: 'skipped', reasonCode } })
  }

  /** EventRouter unsubscribers per team — the event-kind parallel of scheduler jobs. */
  const eventUnsubs = new Map<string, Unsubscribe[]>()

  function addTriggerJob(trigger: TeamTrigger): void {
    if (trigger.sourceType !== 'schedule') return // event-kind triggers route via EventRouter
    const schedule = toSchedule(trigger.config)
    if (!schedule) {
      console.warn(`${LOG_TAG} trigger ${trigger.id} has no valid schedule config, skipping`)
      return
    }
    const id = jobId(trigger.teamId, trigger.id)
    const job = {
      id,
      name: `team:${trigger.teamId}`,
      schedule,
      enabled: true,
      kind: TEAM_JOB_KIND,
      metadata: { teamId: trigger.teamId, triggerId: trigger.id },
    }
    try {
      // Idempotent: scheduler jobs persist across restarts, so rehydrate must not
      // blindly re-insert (UNIQUE id). Reuse an existing job when the schedule is
      // unchanged (preserves its anchor); re-create only when it changed.
      const existing = scheduler.getJob(id)
      if (existing) {
        if (JSON.stringify(existing.schedule) !== JSON.stringify(schedule)) {
          scheduler.removeJob(id)
          scheduler.addJob(job)
        } else {
          scheduler.resumeJob(id)
        }
      } else {
        scheduler.addJob(job)
      }
    } catch (err) {
      console.error(`${LOG_TAG} failed to add job for trigger ${trigger.id}:`, err)
    }
  }

  function removeTeamJobs(teamId: string): void {
    const jobs = scheduler.listJobs({ metadata: { teamId } })
    for (const job of jobs) {
      if ((job.kind ?? 'app') === TEAM_JOB_KIND) scheduler.removeJob(job.id)
    }
  }

  /** Subscribe an event-kind trigger to the EventRouter; skip schedule/invalid. */
  function addEventSubscription(trigger: TeamTrigger): void {
    if (trigger.sourceType === 'schedule') return
    const filter = sourceConfigToEventFilter(
      trigger.sourceType,
      trigger.config as Record<string, unknown>
    )
    if (!filter) {
      console.warn(`${LOG_TAG} trigger ${trigger.id} (${trigger.sourceType}) produced no filter, skipping`)
      return
    }
    const unsub = eventRouter.on(filter, async (event: AutomationEvent) => {
      // Reentrancy guard mirrors the scheduler due handler: skip if the team is
      // gone or already running an epoch.
      const team = store.getTeamById(trigger.teamId)
      if (!team) return
      const activeEpochId = activeRunEpochId(trigger.teamId)
      if (activeEpochId) {
        const source = trigger.sourceType === 'wecom' ? 'im_message' : trigger.sourceType === 'file' || trigger.sourceType === 'webhook' ? trigger.sourceType : 'event'
        skip(trigger.teamId, source, 'team_busy', team)
        console.log(`${LOG_TAG} team ${trigger.teamId} already running (epoch=${activeEpochId}); skip event ${event.type}`)
        return
      }
      try {
        await runTeam(trigger.teamId, { type: 'event', triggerId: trigger.id })
      } catch (err) {
        console.error(`${LOG_TAG} event-triggered runTeam failed for team ${trigger.teamId}:`, err)
      }
    })
    const arr = eventUnsubs.get(trigger.teamId) ?? []
    arr.push(unsub)
    const watchedSpaceId = trigger.sourceType === 'file' ? store.getTeamById(trigger.teamId)?.owningSpaceId : undefined
    if (watchedSpaceId && deps.fileWatch) {
      const holder = `team-trigger:${trigger.teamId}:${trigger.id}`
      deps.fileWatch.retain(watchedSpaceId, holder)
      arr.push(() => deps.fileWatch?.release(watchedSpaceId, holder))
    }
    eventUnsubs.set(trigger.teamId, arr)
  }

  function removeEventSubscriptions(teamId: string): void {
    const arr = eventUnsubs.get(teamId)
    if (!arr) return
    for (const unsub of arr) {
      try {
        unsub()
      } catch (err) {
        console.error(`${LOG_TAG} failed to unsubscribe event handler for team ${teamId}:`, err)
      }
    }
    eventUnsubs.delete(teamId)
  }

  return {
    registerHandler(): void {
      scheduler.onJobDue(TEAM_JOB_KIND, async (job: SchedulerJob): Promise<RunOutcome> => {
        const teamId = (job.metadata as { teamId?: string } | undefined)?.teamId
        const triggerId = (job.metadata as { triggerId?: string } | undefined)?.triggerId
        if (!teamId) {
          console.warn(`${LOG_TAG} job ${job.id} has no teamId in metadata`)
          return 'skipped'
        }

        // Reentrancy guard: skip if the team is gone or already running an epoch.
        const team = store.getTeamById(teamId)
        if (!team) {
          console.warn(`${LOG_TAG} team ${teamId} not found; removing orphan job ${job.id}`)
          scheduler.removeJob(job.id)
          return 'skipped'
        }
        const activeEpochId = activeRunEpochId(teamId)
        if (activeEpochId) {
          skip(teamId, 'schedule', 'team_busy', team)
          console.log(`${LOG_TAG} team ${teamId} already running (epoch=${activeEpochId}); skip`)
          return 'skipped'
        }

        try {
          await runTeam(teamId, { type: 'schedule', triggerId })
          return 'useful'
        } catch (err) {
          console.error(`${LOG_TAG} runTeam failed for team ${teamId}:`, err)
          return 'error'
        }
      })
      console.log(`${LOG_TAG} registered scheduler handler for kind='${TEAM_JOB_KIND}'`)
    },

    rehydrate(): void {
      const triggers = store.listAllEnabledTriggers()
      let scheduleCount = 0
      let eventCount = 0
      for (const trigger of triggers) {
        if (trigger.sourceType === 'schedule') {
          addTriggerJob(trigger)
          scheduleCount++
        } else {
          addEventSubscription(trigger)
          eventCount++
        }
      }
      console.log(`${LOG_TAG} rehydrated ${scheduleCount} schedule + ${eventCount} event trigger(s)`)
    },

    syncTeam(teamId: string): void {
      removeTeamJobs(teamId)
      removeEventSubscriptions(teamId)
      for (const trigger of store.listTriggersByTeam(teamId)) {
        if (!trigger.enabled) continue
        if (trigger.sourceType === 'schedule') addTriggerJob(trigger)
        else addEventSubscription(trigger)
      }
    },

    removeTeam(teamId: string): void {
      removeTeamJobs(teamId)
      removeEventSubscriptions(teamId)
    },
  }
}
