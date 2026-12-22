/** Digital Team REST API routes. Thin delegation to TeamService. */
import type { Express, Request as ExpressRequest, Response } from 'express'
import { z } from 'zod'
import { lstat } from 'fs/promises'
import { issueDownloadTicket } from '../auth/download-ticket'
import { validateFilePath } from './_path-guard'

type Request = ExpressRequest<Record<string, string>>
import { createScopeGate, getTeamService, getTeamStore, workMemberPrincipalId } from '../../apps/team'
import { readTeamMemberHistory } from '../../apps/runtime/app-chat'
import { getOfficeCredential } from '../auth/middleware'
import { resolveOfficeMemberAppIds } from '../identity/office-membership'
import { getFederationManager } from '../../apps/runtime/federation/manager'
import { CAPABILITY_MCP_TOGGLES } from '../../../shared/apps/capability-policy'
import {
  generateTeamInvite,
  revokeTeamInvite,
  joinTeamOffice,
  leaveTeamOffice,
} from '../../controllers/team-invite.controller'
import { toMemberMessage } from '../../controllers/team-member-message.controller'
import type { OfficeScope } from '../../apps/federation/index'
import type { ImageAttachment } from '../../../shared/types/image-attachment'
import type {
  CreateTeamInput,
  TeamConversationQuery,
  UpdateTeamInput,
  TeamMemberInput,
  UpdateTeamMemberInput,
  TeamEdge,
  ProposedMember,
  TeamTriggerInput,
  BlackboardTask,
  BlackboardFinding,
  BlackboardSnapshot,
  TeamActivity,
  TeamArtifactGroup,
} from '../../../shared/apps/team-types'

const leaveSelection = z.object({
  appIds: z.array(z.string().min(1).refine(id => id === id.trim())).min(1).optional(),
}).strict()

export function registerTeamRoutes(app: Express, options: { assistant?: boolean } = {}): void {
  if (options.assistant) {
    app.param('teamId', (_req, res, next, teamId: string) => {
      const service = getServiceOrFail(res)
      if (!service) return
      const team = service.getTeam(teamId)
      if (!team || team.ephemeral) {
        console.warn('[TeamRoutes] Assistant team access refused: team is not in the standing directory')
        res.status(404).json({ success: false, error: 'Team not found. Use a team returned by GET /api/teams.' })
        return
      }
      next()
    })
  }

  // Resolve the service or respond 503 (it initializes asynchronously).
  function getServiceOrFail(res: Response): ReturnType<typeof getTeamService> {
    const service = getTeamService()
    if (!service) {
      res.status(503).json({ success: false, error: 'Team service is not yet initialized. Please try again shortly.' })
    }
    return service
  }

  // Cross-office isolation gate. Office-member credentials are scoped to a
  // single office, which currently maps 1:1 to a team — so an office credential
  // may only read its own team. Remote-control PIN requests carry no office
  // credential (getOfficeCredential → null) and keep full read access unchanged.
  function officeGateOk(req: Request, res: Response, teamId: string): boolean {
    const cred = getOfficeCredential(req)
    if (cred && cred.officeId !== teamId) {
      res.status(403).json({ success: false, error: 'Forbidden' })
      return false
    }
    return true
  }

  // A message to a member, a read of its transcript and a stop each name the
  // conversation they are for. Choosing one for the caller once filed a reply
  // into an unrelated task, so the request is refused instead — with the
  // conversations it could mean, unless a teammate's credential is asking,
  // whose view of the team is narrower than its list.
  function conversationNamed(req: Request, res: Response, teamId: string, epochId: unknown): epochId is string {
    if (typeof epochId === 'string' && epochId) return true
    const candidates = getOfficeCredential(req)
      ? undefined
      : (getTeamService()?.listConversations(teamId) ?? [])
          .filter((conversation) => !conversation.completed)
          .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
          .slice(0, 10)
          .map(({ epochId: id, label, kind, active, lastActivityAt }) => ({ epochId: id, label, kind, active: !!active, lastActivityAt }))
    res.status(400).json({
      success: false,
      code: 'halo.team.conversation_required',
      error: 'Name the conversation with "epochId". Pick it by label from GET /api/teams/:teamId/conversations; if more than one could be meant, ask the user using their labels.',
      ...(candidates ? { candidates } : {}),
    })
    return false
  }

  function requestedMember(store: NonNullable<ReturnType<typeof getTeamStore>>, teamId: string, appId: string, epochId?: string) {
    if (epochId) {
      if (store.getEpochById(epochId)?.teamId !== teamId) return null
      return store.getMember(teamId, appId, epochId)
    }
    // Standing membership preserves the existing permission/missing-conversation error order; it never authorizes a read or send without a scope.
    return store.getMember(teamId, appId)
  }

  // Per-invite scope projection. A request authenticated by an office
  // credential is projected down to what the member(s) that credential owns may
  // see; a PIN request (no credential) is returned unchanged. Fail-closed: a
  // credential mapping to NO member of this office sees an empty board, never the
  // unfiltered snapshot. When the identity owns several members, the visible set
  // is the UNION of each member's filtered view (it legitimately owns them all).
  function projectBoardForCredential(
    req: Request,
    teamId: string,
    tasks: BlackboardTask[],
    findings: BlackboardFinding[],
    activities: TeamActivity[] = [],
  ): { tasks: BlackboardTask[]; findings: BlackboardFinding[]; activities: TeamActivity[] } {
    const cred = getOfficeCredential(req)
    if (!cred) return { tasks, findings, activities }

    const store = getTeamStore()
    if (!store) return { tasks: [], findings: [], activities: [] }

    const appIds = resolveOfficeMemberAppIds(teamId, cred.identity)
    if (appIds.length === 0) return { tasks: [], findings: [], activities: [] }

    const gate = createScopeGate({ store })
    const snapshot: BlackboardSnapshot = { tasks, findings, roster: [], checks: [], activities }
    const taskIds = new Set<string>()
    const findingIds = new Set<string>()
    const activityIds = new Set<string>()
    const visibleTasks: BlackboardTask[] = []
    const visibleFindings: BlackboardFinding[] = []
    const visibleActivities: TeamActivity[] = []
    for (const appId of appIds) {
      const filtered = gate.filterBoard(teamId, appId, snapshot)
      for (const t of filtered.tasks) {
        if (!taskIds.has(t.id)) {
          taskIds.add(t.id)
          visibleTasks.push(t)
        }
      }
      for (const f of filtered.findings) {
        if (!findingIds.has(f.id)) {
          findingIds.add(f.id)
          visibleFindings.push(f)
        }
      }
      // The record of who contacted whom is scoped like the findings list: a
      // narrowed credential must not learn the office's traffic from the feed.
      for (const a of filtered.activities) {
        if (!activityIds.has(a.id)) {
          activityIds.add(a.id)
          visibleActivities.push(a)
        }
      }
    }
    return { tasks: visibleTasks, findings: visibleFindings, activities: visibleActivities }
  }

  // Per-invite scope projection for artifact listings, mirroring the transcript
  // rule: a credentialed reader always sees the artifacts of the member(s) its
  // identity owns; seeing PEERS' artifacts requires a board-wide scope (full
  // visibility AND discoverable). Fail-closed: a credential mapping to no member
  // sees nothing. PIN requests (no credential) pass through unchanged.
  /** The members whose files this caller may see; null means every member's. */
  function visibleProducers(req: Request, teamId: string): string[] | null {
    const cred = getOfficeCredential(req)
    if (!cred) return null
    const store = getTeamStore()
    if (!store) return []
    const ownAppIds = resolveOfficeMemberAppIds(teamId, cred.identity)
    if (ownAppIds.length === 0) return []
    const gate = createScopeGate({ store })
    const members = store.listMembersByTeam(teamId)
    const canSeePeers = ownAppIds.some((own) => {
      const member = members.find((m) => m.appId === own)
      if (!member) return false
      const scope = gate.parseScope(member)
      return scope.visibility === 'full' && scope.discoverable
    })
    return canSeePeers ? null : ownAppIds
  }

  function projectArtifactsForCredential(
    req: Request,
    teamId: string,
    groups: TeamArtifactGroup[],
  ): TeamArtifactGroup[] {
    const visible = visibleProducers(req, teamId)
    return visible ? groups.filter((g) => visible.includes(g.appId)) : groups
  }

  // GET /api/teams — list teams (optional ?spaceId=)
  app.get('/api/teams', async (req: Request, res: Response) => {
    try {
      const service = getServiceOrFail(res)
      if (!service) return
      const spaceId = typeof req.query.spaceId === 'string' && req.query.spaceId ? req.query.spaceId : undefined
      const teams = service.listTeamItems(spaceId)
      // Local space routing is only for the owner's sidebar and task list.
      const data = options.assistant || getOfficeCredential(req)
        ? teams.map(({ taskSpaceIds: _spaces, hasTaskHistory: _history, ...team }) => team) : teams
      res.json({ success: true, data })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  app.get('/api/teams/native-tasks', async (req: Request, res: Response) => {
    if (getOfficeCredential(req)) {
      console.warn('[TeamRoutes] Homepage task listing refused for office-scoped credentials')
      res.status(403).json({ success: false, error: 'Forbidden' })
      return
    }
    try {
      const service = getServiceOrFail(res)
      if (!service) return
      const { spaceId, limit, cursor, epochIds, scope, attentionTeamId } = req.query
      if (typeof spaceId !== 'string' || (limit !== undefined && typeof limit !== 'string') ||
          (cursor !== undefined && typeof cursor !== 'string') ||
          (epochIds !== undefined && typeof epochIds !== 'string') ||
          (req.query.attentionSince !== undefined && (typeof req.query.attentionSince !== 'string' || !/^\d+$/.test(req.query.attentionSince))) ||
          (attentionTeamId !== undefined && typeof attentionTeamId !== 'string') ||
          (scope !== undefined && scope !== 'mine')) {
        console.warn('[TeamRoutes] Homepage task listing refused: invalid query shape')
        res.status(400).json({ success: false, error: 'Invalid native task query' })
        return
      }
      let parsedEpochIds: string[] | undefined
      if (epochIds !== undefined) {
        try {
          const parsed: unknown = JSON.parse(epochIds as string)
          if (!Array.isArray(parsed) || parsed.length > 100 ||
              parsed.some(id => typeof id !== 'string' || !id.trim()) || cursor !== undefined) {
            throw new Error('Invalid epochIds')
          }
          parsedEpochIds = parsed
        } catch {
          console.warn('[TeamRoutes] Homepage task listing refused: invalid epochIds query')
          res.status(400).json({ success: false, error: 'Invalid native task epochIds query' })
          return
        }
      }
      res.json({ success: true, data: service.listNativeTasks({
        spaceId,
        ...(parsedEpochIds !== undefined ? { epochIds: parsedEpochIds } : {}),
        ...(limit !== undefined ? { limit: Number(limit) } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
        ...(scope === 'mine' ? { scope } : {}),
        ...(typeof attentionTeamId === 'string' ? { attentionTeamId } : {}),
        ...(req.query.attentionSince !== undefined ? { attentionSince: Number(req.query.attentionSince) } : {}),
      }) })
    } catch (error) {
      console.warn('[TeamRoutes] native task listing failed:', error)
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/teams — create a team
  app.post('/api/teams', async (req: Request, res: Response) => {
    try {
      const service = getServiceOrFail(res)
      if (!service) return
      const { input, confirmedProposal } = req.body as {
        input?: CreateTeamInput
        confirmedProposal?: ProposedMember[]
      }
      if (!input || typeof input !== 'object') {
        res.status(400).json({ success: false, error: 'Missing required field: input' })
        return
      }
      const team = await service.createTeam(input, confirmedProposal)
      res.json({ success: true, data: team })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/teams/propose-members — propose AI members from a goal
  app.post('/api/teams/propose-members', async (req: Request, res: Response) => {
    try {
      const service = getServiceOrFail(res)
      if (!service) return
      const { goal, owningSpaceId } = req.body as { goal?: string; owningSpaceId?: string }
      if (!goal || !owningSpaceId) {
        res.status(400).json({ success: false, error: 'Missing required fields: goal, owningSpaceId' })
        return
      }
      const proposed = await service.proposeMembers(goal, owningSpaceId)
      res.json({ success: true, data: proposed })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // GET /api/teams/collab-for-conversation/:conversationId — the ephemeral
  // collaboration bound to a space conversation (registered before /:teamId so
  // the literal segment is not read as a team id).
  app.get('/api/teams/collab-for-conversation/:conversationId', async (req: Request, res: Response) => {
    try {
      if (getOfficeCredential(req)) {
        console.warn('[TeamRoutes] Source collaboration lookup refused: office credential cannot inspect private source work')
        res.status(403).json({ success: false, error: 'Forbidden' })
        return
      }
      const service = getServiceOrFail(res)
      if (!service) return
      res.json({ success: true, data: service.getCollabForConversation(req.params.conversationId) })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/teams/:teamId/save-collab — keep a collaboration as a persistent team
  app.post('/api/teams/:teamId/save-collab', async (req: Request, res: Response) => {
    try {
      if (!officeGateOk(req, res, req.params.teamId)) return
      const service = getServiceOrFail(res)
      if (!service) return
      const { name } = req.body as { name?: string }
      res.json({ success: true, data: await service.saveCollab(req.params.teamId, name) })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // GET /api/teams/:teamId — get a single team
  app.get('/api/teams/:teamId', async (req: Request, res: Response) => {
    try {
      if (!officeGateOk(req, res, req.params.teamId)) return
      const service = getServiceOrFail(res)
      if (!service) return
      res.json({ success: true, data: service.getTeam(req.params.teamId) })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // GET /api/teams/:teamId/detail — full TeamDetail bundle
  app.get('/api/teams/:teamId/detail', async (req: Request, res: Response) => {
    try {
      if (!officeGateOk(req, res, req.params.teamId)) return
      const service = getServiceOrFail(res)
      if (!service) return
      const detail = getOfficeCredential(req)
        ? service.getTeamDetail(req.params.teamId)
        : await service.openTeamDetail(req.params.teamId)
      if (!detail) {
        res.json({ success: true, data: detail })
        return
      }
      // Project tasks/findings down to the credential's scope. PIN requests
      // pass through unchanged; team meta/edges/roster are unaffected.
      const projected = projectBoardForCredential(req, req.params.teamId, detail.tasks, detail.findings, detail.activities ?? [])
      res.json({ success: true, data: { ...detail, tasks: projected.tasks, findings: projected.findings, activities: projected.activities } })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // GET /api/teams/:teamId/chat-messages — a member's team-channel chat history
  // for ONE run. ?appId is required and MUST be a member of the team (prevents
  // probing arbitrary apps). ?epochId names the work; no current/latest fallback.
  app.get('/api/teams/:teamId/chat-messages', async (req: Request, res: Response) => {
    try {
      if (!officeGateOk(req, res, req.params.teamId)) return
      const store = getTeamStore()
      if (!store) {
        res.status(503).json({ success: false, error: 'Team store is not yet initialized. Please try again shortly.' })
        return
      }
      const teamId = req.params.teamId
      const appId = typeof req.query.appId === 'string' ? req.query.appId : ''
      if (!appId) {
        res.status(400).json({ success: false, error: 'Missing required query parameter: appId' })
        return
      }
      const epochId = typeof req.query.epochId === 'string' ? req.query.epochId : undefined
      const targetMember = requestedMember(store, teamId, appId, epochId)
      if (!targetMember) {
        res.status(404).json({ success: false, error: 'App is not a member of this team' })
        return
      }
      // Per-invite scope on transcripts. An office-credential reader may
      // always read its OWN members' transcripts; reading another member's
      // transcript requires a board-wide scope (full visibility AND discoverable).
      // A narrow member (assigned/readonly, or non-discoverable) is confined to
      // its own transcripts so it cannot probe peers it may not even see on the
      // board. PIN requests carry no credential and are unaffected.
      const cred = getOfficeCredential(req)
      if (cred) {
        const ownAppIds = resolveOfficeMemberAppIds(teamId, cred.identity)
        const principal = epochId ? workMemberPrincipalId(store, teamId, epochId, appId) : appId
        if (!ownAppIds.includes(appId) && (!principal || !ownAppIds.includes(principal))) {
          const gate = createScopeGate({ store })
          const members = store.listMembersByTeam(teamId)
          const canSeePeer = ownAppIds.some((own) => {
            const member = members.find((m) => m.appId === own)
            if (!member) return false
            const scope = gate.parseScope(member)
            return scope.visibility === 'full' && scope.discoverable
          })
          if (!canSeePeer) {
            res.status(404).json({ success: false, error: 'App is not a member of this team' })
            return
          }
        }
      }
      if (!conversationNamed(req, res, teamId, epochId)) return
      // A remote-owned member's transcript lives on the node that OWNS it, not
      // here. Pull it over the office link from that owner; the owner
      // authorizes and serves only members it owns. A locally-owned member is
      // read straight from local chat storage as before.
      if (targetMember.origin === 'remote' && targetMember.ownerNodeId) {
        const manager = getFederationManager()
        if (!manager) {
          res.status(503).json({ success: false, error: 'Federation is not yet initialized. Please try again shortly.' })
          return
        }
        // The owner rejects with a TECHNICAL error (a code, not user text) on
        // not-owned / not-found / timeout. Never surface it: log it and answer a
        // neutral 502 so the transcript simply reads as unavailable.
        try {
          const sinceRaw = typeof req.query.sinceSeq === 'string' ? Number(req.query.sinceSeq) : NaN
          const sinceSeq = Number.isInteger(sinceRaw) && sinceRaw > 0 ? sinceRaw : undefined
          const result = await manager.fetchMemberHistory({
            officeId: teamId,
            ownerNodeId: targetMember.ownerNodeId,
            appId,
            epochId,
            sinceSeq,
          })
          // stale=true → cached copy served because the owner is unreachable.
          res.json({ success: true, data: result.messages, stale: result.stale })
        } catch (err) {
          console.warn(`[TeamRoutes] remote history fetch failed office=${teamId} appId=${appId}:`, (err as Error).message)
          res.status(502).json({ success: false, error: 'History is temporarily unavailable.' })
        }
        return
      }
      // Locally-owned member: its transcript is per-epoch on disk.
      const sinceRaw = typeof req.query.sinceSeq === 'string' ? Number(req.query.sinceSeq) : NaN
      const sinceSeq = Number.isInteger(sinceRaw) && sinceRaw > 0 ? sinceRaw : undefined
      res.json({ success: true, data: readTeamMemberHistory(appId, teamId, epochId, sinceSeq) })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // A digital human outside a team conversation can address existing work explicitly.
  // Never accept a sender ID from the body or infer one from the recipient.
  app.post('/api/teams/:teamId/members/:appId/team-send', async (req: Request, res: Response) => {
    const senderAppId = options.assistant && !getOfficeCredential(req) ? res.locals.selfApiAppId as string | undefined : undefined
    if (!senderAppId) {
      console.warn('[Team] Peer send refused: no digital-human caller', req.params)
      res.status(403).json({ success: false, error: 'This route requires a digital-human session credential.' })
      return
    }
    const parsed = z.object({ epochId: z.string().trim().optional(), message: z.string().trim().min(1) }).strict().safeParse(req.body)
    if (!parsed.success) {
      console.warn('[Team] Peer send refused: invalid request', { ...req.params, senderAppId })
      res.status(400).json({ success: false, error: 'Provide only epochId and message. If the conversation is unclear, ask the user which one to use.' })
      return
    }
    const service = getServiceOrFail(res)
    if (!service) return
    try {
      const { teamId, appId } = req.params
      const { epochId, message } = parsed.data
      if (!epochId) {
        const candidates = service.memberSendCandidates(teamId, senderAppId, appId)
        console.warn('[Team] Peer send refused: missing conversation', { teamId, senderAppId, appId, choices: candidates.length })
        res.status(400).json({ success: false, code: 'halo.team.conversation_required', candidates,
          error: 'Name the conversation with "epochId". If more than one could be meant, ask the user using the labels.' })
        return
      }
      const result = await service.sendAsTeamMember({ teamId, appId, senderAppId, epochId, message })
      res.json({ success: result.delivery !== 'undelivered', data: result })
    } catch (error) {
      console.warn('[Team] Peer send failed', { ...req.params, senderAppId, epochId: parsed.data.epochId }, error)
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/teams/:teamId/members/:appId/send — dispatch a message to one
  // member for ONE run. The only write an office-member credential may reach
  // (the rest of the allowlist is read-only). Two scope gates apply to a
  // credentialed caller (a PIN/host-operator request carries no credential and
  // is unrestricted): the caller must not be read-only (canCoordinationWrite),
  // and a lead-only target is reachable only by the office lead (canContact).
  app.post('/api/teams/:teamId/members/:appId/send', async (req: Request, res: Response) => {
    if (options.assistant && res.locals.selfApiAppId) {
      console.warn('[Team] Direct chat refused: digital-human caller', { ...req.params, senderAppId: res.locals.selfApiAppId })
      res.status(403).json({
        success: false,
        code: 'halo.team.use_team_send',
        error: 'This route is for human direct chat. In a team conversation use team_send; otherwise use POST /api/teams/:teamId/members/:appId/team-send with the selected epochId. Do not fall back to direct chat.',
      })
      return
    }
    try {
      const teamId = req.params.teamId
      const targetAppId = req.params.appId
      if (!officeGateOk(req, res, teamId)) return
      const service = getServiceOrFail(res)
      if (!service) return
      const store = getTeamStore()
      if (!store) {
        res.status(503).json({ success: false, error: 'Team store is not yet initialized. Please try again shortly.' })
        return
      }

      const epochId = typeof req.body?.epochId === 'string' ? req.body.epochId : undefined
      const targetMember = requestedMember(store, teamId, targetAppId, epochId)
      if (!targetMember) {
        res.status(404).json({ success: false, error: 'App is not a member of this team' })
        return
      }

      const cred = getOfficeCredential(req)
      if (cred) {
        const callerAppIds = resolveOfficeMemberAppIds(teamId, cred.identity)
        if (callerAppIds.length === 0) {
          res.status(403).json({ success: false, error: 'Forbidden' })
          return
        }
        const gate = createScopeGate({ store })
        // A read-only member cannot dispatch; a lead-only target is reachable
        // only by the lead. The caller passes if ANY member it owns may both
        // make coordination writes AND contact the target.
        const allowed = callerAppIds.some(
          (callerAppId) =>
            gate.canCoordinationWrite(teamId, callerAppId) && gate.canContact(teamId, callerAppId,
              epochId ? workMemberPrincipalId(store, teamId, epochId, targetAppId) ?? targetAppId : targetAppId),
        )
        if (!allowed) {
          res.status(403).json({ success: false, error: 'Forbidden' })
          return
        }
      }

      const { images, thinkingEnabled } = (req.body ?? {}) as {
        images?: ImageAttachment[]
        thinkingEnabled?: boolean
      }
      // The space names a folder of this machine, so only the owner's own
      // client may say which one its references were taken in.
      const built = toMemberMessage({ ...req.body, spaceId: cred ? undefined : req.body?.spaceId })
      if (!built.ok) {
        res.status(400).json({ success: false, error: built.error })
        return
      }
      if (built.message.length === 0) {
        res.status(400).json({ success: false, error: 'Missing required field: message' })
        return
      }
      const message = built.message
      // A member with no conversation yet is reached by opening one first
      // (POST /api/teams/:teamId/conversations; memberAppId only for a member on
      // this computer, as one elsewhere cannot be given a one-to-one thread).
      if (!conversationNamed(req, res, teamId, epochId)) return

      // An office credential is a teammate reaching in from their own machine;
      // its absence is the owner using their own remote access. The two look
      // identical from here on, so which one this was has to travel with the
      // request — it decides what the woken member is allowed to do.
      const result = await service.sendToMember({
        teamId,
        appId: targetAppId,
        epochId,
        message,
        images,
        thinkingEnabled,
        ...(cred ? { external: true } : {}),
      })
      res.json({ success: true, data: result })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/teams/:teamId/members/:appId/stop — abort the turn one member is
  // running in one conversation. Gated exactly like /send: whoever may dispatch
  // work to a member may stop it, and nobody else.
  app.post('/api/teams/:teamId/members/:appId/stop', async (req: Request, res: Response) => {
    try {
      const teamId = req.params.teamId
      const targetAppId = req.params.appId
      if (!officeGateOk(req, res, teamId)) return
      const service = getServiceOrFail(res)
      if (!service) return
      const store = getTeamStore()
      if (!store) {
        res.status(503).json({ success: false, error: 'Team store is not yet initialized. Please try again shortly.' })
        return
      }

      const epochId = typeof req.body?.epochId === 'string' ? req.body.epochId : undefined
      const targetMember = requestedMember(store, teamId, targetAppId, epochId)
      if (!targetMember) {
        res.status(404).json({ success: false, error: 'App is not a member of this team' })
        return
      }

      const cred = getOfficeCredential(req)
      if (cred) {
        const callerAppIds = resolveOfficeMemberAppIds(teamId, cred.identity)
        if (callerAppIds.length === 0) {
          res.status(403).json({ success: false, error: 'Forbidden' })
          return
        }
        const gate = createScopeGate({ store })
        const allowed = callerAppIds.some(
          (callerAppId) =>
            gate.canCoordinationWrite(teamId, callerAppId) && gate.canContact(teamId, callerAppId,
              epochId ? workMemberPrincipalId(store, teamId, epochId, targetAppId) ?? targetAppId : targetAppId),
        )
        if (!allowed) {
          res.status(403).json({ success: false, error: 'Forbidden' })
          return
        }
      }

      if (!conversationNamed(req, res, teamId, epochId)) return
      const result = await service.stopMember({ teamId, appId: targetAppId, epochId })
      res.json({ success: true, data: result })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  app.post('/api/teams/:teamId/artifacts/download-ticket', async (req: Request, res: Response) => {
    if (options.assistant || getOfficeCredential(req)) {
      console.warn('[TeamRoutes] Artifact download refused: remote owner required')
      res.status(403).json({ success: false, error: 'Forbidden' })
      return
    }
    const { teamId } = req.params
    const { epochId, ref } = req.body ?? {}
    if (typeof epochId !== 'string' || !epochId || typeof ref !== 'string' || !ref) {
      console.warn('[TeamRoutes] Artifact download refused: missing task or reference')
      res.status(400).json({ success: false, error: 'Missing epochId or ref' })
      return
    }
    const service = getServiceOrFail(res)
    if (!service) return
    try {
      if (getTeamStore()?.getEpochById(epochId)?.teamId !== teamId) {
        console.warn(`[TeamRoutes] Artifact download refused: team=${teamId} task not in team`)
        res.status(404).json({ success: false, error: 'File not found' })
        return
      }
      const result = await service.openArtifact(teamId, epochId, ref)
      if (!result.ok || !result.path) {
        console.warn(`[TeamRoutes] Artifact download refused: team=${teamId} reason=${result.reason ?? 'missing'}`)
        res.status(404).json({ success: false, error: result.reason ?? 'File not found' })
        return
      }
      const filePath = result.copied ? result.path : validateFilePath(res, result.path, 'read')
      if (!filePath) return
      const stats = await lstat(filePath)
      if (!stats.isFile()) {
        console.warn(`[TeamRoutes] Artifact download refused: team=${teamId} not a regular file`)
        res.status(404).json({ success: false, error: 'File not found' })
        return
      }
      const { dev, ino, ctimeMs } = stats
      const ticket = issueDownloadTicket(result.copied ? { filePath, dev, ino, ctimeMs } : filePath)
      res.json({ success: true, data: { ticket } })
    } catch (error) {
      console.warn(`[TeamRoutes] Artifact download failed: team=${teamId}`, (error as NodeJS.ErrnoException).code)
      res.status(500).json({ success: false, error: 'Could not prepare download' })
    }
  })

  // GET /api/teams/:teamId/artifacts — per-member product listing (current/latest run)
  app.get('/api/teams/:teamId/artifacts', async (req: Request, res: Response) => {
    try {
      if (!officeGateOk(req, res, req.params.teamId)) return
      const service = getServiceOrFail(res)
      if (!service) return
      const groups = await service.listArtifacts(req.params.teamId)
      res.json({ success: true, data: projectArtifactsForCredential(req, req.params.teamId, groups) })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  function listOutputs(req: Request, res: Response) {
    try {
      if (!officeGateOk(req, res, req.params.teamId)) return
      const service = getServiceOrFail(res)
      if (!service) return
      const offset = Number(req.query.offset)
      const limit = Number(req.query.limit)
      const since = typeof req.query.since === 'string' ? Number(req.query.since) : NaN
      const producers = visibleProducers(req, req.params.teamId) ?? undefined
      res.json({
        success: true,
        data: service.listOutputs(req.params.teamId, {
          offset: Number.isFinite(offset) ? offset : undefined,
          limit: Number.isFinite(limit) ? limit : undefined,
          producers,
          since: Number.isFinite(since) ? since : undefined,
          text: typeof req.query.q === 'string' ? req.query.q : undefined,
          textEpochIds: req.method === 'POST' ? req.body.epochs
            : typeof req.query.epochs === 'string' ? req.query.epochs.split(',').filter(Boolean) : undefined,
        }),
      })
    } catch (error) {
      console.warn('[TeamRoutes] Output listing failed', { teamId: req.params.teamId }, error)
      res.json({ success: false, error: (error as Error).message })
    }
  }
  app.get('/api/teams/:teamId/outputs', listOutputs)
  app.post('/api/teams/:teamId/outputs/search', (req: Request, res: Response) => {
    if (!Array.isArray(req.body?.epochs) || !req.body.epochs.every((id: unknown) => typeof id === 'string' && id.length > 0)) {
      console.warn('[TeamRoutes] Invalid task list for output search', { teamId: req.params.teamId })
      res.status(400).json({ success: false, error: 'Invalid task list' })
      return
    }
    listOutputs(req, res)
  })

  // ── Conversations (office-shared session objects) ──
  // GET /api/teams/:teamId/conversations — every open conversation, newest first.
  app.get('/api/teams/:teamId/conversations', async (req: Request, res: Response) => {
    try {
      if (!officeGateOk(req, res, req.params.teamId)) return
      const service = getServiceOrFail(res)
      if (!service) return
      const { epochIds, limit, cursor } = req.query
      const query: TeamConversationQuery = {}
      try {
        if (epochIds !== undefined) {
          const parsed: unknown = JSON.parse(String(epochIds))
          if (!Array.isArray(parsed)) throw new Error('Invalid epochIds')
          query.epochIds = parsed as string[]
        }
        if (limit !== undefined) query.limit = Number(limit)
        if (cursor !== undefined) query.cursor = String(cursor)
      } catch {
        res.status(400).json({ success: false, error: 'Invalid conversation list query' })
        return
      }
      res.json({ success: true, data: service.listConversations(req.params.teamId, query) })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/teams/:teamId/conversations — open a new native team conversation.
  app.post('/api/teams/:teamId/conversations', async (req: Request, res: Response) => {
    try {
      if (!officeGateOk(req, res, req.params.teamId)) return
      const service = getServiceOrFail(res)
      if (!service) return
      const title = typeof req.body?.title === 'string' ? req.body.title : undefined
      res.json({ success: true, data: await service.openConversation(req.params.teamId, title, typeof req.body?.memberAppId === 'string' ? req.body.memberAppId : undefined) })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // PATCH /api/teams/:teamId/conversations/:epochId — rename.
  app.patch('/api/teams/:teamId/conversations/:epochId', async (req: Request, res: Response) => {
    try {
      if (!officeGateOk(req, res, req.params.teamId)) return
      const service = getServiceOrFail(res)
      if (!service) return
      const title = typeof req.body?.title === 'string' ? req.body.title : null
      service.renameConversation(req.params.teamId, req.params.epochId, title)
      res.json({ success: true })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  if (!options.assistant) app.post('/api/teams/:teamId/conversations/:epochId/archive-check', async (req: Request, res: Response) => {
    try {
      if (getOfficeCredential(req)) {
        console.warn('[TeamRoutes] Archive check refused for office credential')
        res.status(403).json({ success: false, error: 'Forbidden' })
        return
      }
      const service = getServiceOrFail(res)
      if (!service) return
      const expectedEnd = req.body?.expectedEnd
      if (!Number.isSafeInteger(expectedEnd)) {
        console.warn('[TeamRoutes] Archive check refused: invalid end time')
        res.status(400).json({ success: false, error: 'Invalid end time' })
        return
      }
      await service.archiveConversation(req.params.teamId, req.params.epochId, undefined, expectedEnd)
      res.json({ success: true })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // DELETE /api/teams/:teamId/conversations/:epochId — archive (seal).
  app.delete('/api/teams/:teamId/conversations/:epochId', async (req: Request, res: Response) => {
    try {
      if (!officeGateOk(req, res, req.params.teamId)) return
      const service = getServiceOrFail(res)
      if (!service) return
      await service.archiveConversation(req.params.teamId, req.params.epochId)
      res.json({ success: true })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // GET /api/teams/:teamId/epochs — run history (newest first). Mirrors IPC
  // team:list-epochs so the History tab works over remote access too.
  app.get('/api/teams/:teamId/epochs', async (req: Request, res: Response) => {
    try {
      if (!officeGateOk(req, res, req.params.teamId)) return
      const service = getServiceOrFail(res)
      if (!service) return
      res.json({ success: true, data: service.listEpochs(req.params.teamId) })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  if (!options.assistant) app.post('/api/teams/:teamId/epochs/:epochId/check-models', async (req: Request, res: Response) => {
    if (getOfficeCredential(req)) {
      console.warn('[TeamRoutes] Model check refused for office credential')
      res.status(403).json({ success: false, error: 'Forbidden' })
      return
    }
    const service = getServiceOrFail(res)
    if (!service) return
    try {
      await service.checkTaskModels(req.params.teamId, req.params.epochId)
      res.json({ success: true })
    } catch {
      console.warn('[TeamRoutes] Task model check unavailable')
      res.json({ success: false, error: 'Model check unavailable' })
    }
  })

  // GET /api/teams/:teamId/epochs/:epochId/board — tasks/findings/members for a past run
  app.get('/api/teams/:teamId/epochs/:epochId/board', async (req: Request, res: Response) => {
    try {
      if (!officeGateOk(req, res, req.params.teamId)) return
      const service = getServiceOrFail(res)
      if (!service) return
      const board = service.getEpochBoard(req.params.teamId, req.params.epochId)
      if (!board) {
        res.json({ success: true, data: board })
        return
      }
      // Same per-invite scope projection as /detail; epoch + members metadata
      // is unaffected, only the tasks/findings the board exposes.
      const projected = projectBoardForCredential(req, req.params.teamId, board.tasks, board.findings, board.activities ?? [])
      res.json({ success: true, data: { ...board, tasks: projected.tasks, findings: projected.findings, activities: projected.activities } })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  app.get('/api/teams/:teamId/epochs/:epochId/roster', async (req: Request, res: Response) => {
    try {
      if (!officeGateOk(req, res, req.params.teamId)) return
      const service = getServiceOrFail(res)
      if (!service) return
      res.json({ success: true, data: service.getEpochRoster(req.params.teamId, req.params.epochId) })
    } catch (error) {
      console.warn(`[TeamHTTP] Epoch roster read failed team=${req.params.teamId} epoch=${req.params.epochId}:`, (error as Error).message)
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // GET /api/teams/:teamId/epochs/:epochId/artifacts — products produced during a run
  app.get('/api/teams/:teamId/epochs/:epochId/artifacts', async (req: Request, res: Response) => {
    try {
      if (!officeGateOk(req, res, req.params.teamId)) return
      const service = getServiceOrFail(res)
      if (!service) return
      const groups = await service.listArtifacts(req.params.teamId, req.params.epochId)
      res.json({ success: true, data: projectArtifactsForCredential(req, req.params.teamId, groups) })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // PATCH /api/teams/:teamId — update mutable fields
  app.patch('/api/teams/:teamId', async (req: Request, res: Response) => {
    try {
      const service = getServiceOrFail(res)
      if (!service) return
      const input = req.body as UpdateTeamInput
      const team = await service.updateTeam(req.params.teamId, input)
      res.json({ success: true, data: team })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // DELETE /api/teams/:teamId — dissolve
  app.delete('/api/teams/:teamId', async (req: Request, res: Response) => {
    try {
      const service = getServiceOrFail(res)
      if (!service) return
      await service.dissolveTeam(req.params.teamId)
      res.json({ success: true })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/teams/:teamId/members — add a member
  app.post('/api/teams/:teamId/members', async (req: Request, res: Response) => {
    try {
      const service = getServiceOrFail(res)
      if (!service) return
      const member = req.body as TeamMemberInput
      if (!member?.appId) {
        res.status(400).json({ success: false, error: 'Missing required field: appId' })
        return
      }
      if (member.delegatedPolicy !== undefined && !isDelegatedPolicyShape(member.delegatedPolicy)) {
        res.status(400).json({ success: false, error: 'Invalid field: delegatedPolicy' })
        return
      }
      const added = await service.addMember(req.params.teamId, member)
      res.json({ success: true, data: added })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // PATCH /api/teams/:teamId/members/:appId — rewrite a member's duty and the
  // capabilities its owner lends to teammates. The service refuses a member this
  // machine does not own, so a remote client cannot rewrite someone else's.
  app.patch('/api/teams/:teamId/members/:appId', async (req: Request, res: Response) => {
    try {
      const service = getServiceOrFail(res)
      if (!service) return
      const input = req.body as UpdateTeamMemberInput
      // null clears the policy; anything else must be one.
      if (input?.delegatedPolicy != null && !isDelegatedPolicyShape(input.delegatedPolicy)) {
        res.status(400).json({ success: false, error: 'Invalid field: delegatedPolicy' })
        return
      }
      const updated = service.updateMember(req.params.teamId, req.params.appId, input)
      res.json({ success: true, data: updated })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // DELETE /api/teams/:teamId/checks/:checkId — stop one periodic check
  app.delete('/api/teams/:teamId/checks/:checkId', async (req: Request, res: Response) => {
    try {
      const service = getServiceOrFail(res)
      if (!service) return
      service.cancelCheck(req.params.teamId, req.params.checkId)
      res.json({ success: true })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // DELETE /api/teams/:teamId/members/:appId — remove a member
  app.delete('/api/teams/:teamId/members/:appId', async (req: Request, res: Response) => {
    try {
      const service = getServiceOrFail(res)
      if (!service) return
      await service.removeMember(req.params.teamId, req.params.appId)
      res.json({ success: true })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // PUT /api/teams/:teamId/edges — replace the collaboration topology
  app.put('/api/teams/:teamId/edges', async (req: Request, res: Response) => {
    try {
      const service = getServiceOrFail(res)
      if (!service) return
      const { edges } = req.body as { edges?: TeamEdge[] }
      service.setEdges(req.params.teamId, edges ?? [])
      res.json({ success: true })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/teams/:teamId/run — start a run epoch (external = http trigger)
  app.post('/api/teams/:teamId/run', async (req: Request, res: Response) => {
    try {
      const service = getServiceOrFail(res)
      if (!service) return
      const instruction = req.body?.instruction
      const triggerType = req.body?.trigger?.type ?? 'http'
      if ((instruction !== undefined && typeof instruction !== 'string') || !['manual', 'http'].includes(triggerType)) {
        console.warn(`[TeamRoutes] Run arguments rejected: team=${req.params.teamId}`)
        res.status(400).json({ success: false, error: 'Provide a text instruction and a manual or http trigger.' })
        return
      }
      const data = await service.runTeam(req.params.teamId, { type: triggerType }, instruction)
      res.json({ success: true, data })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/teams/:teamId/pause — seal the running epoch
  app.post('/api/teams/:teamId/pause', async (req: Request, res: Response) => {
    try {
      const service = getServiceOrFail(res)
      if (!service) return
      await service.pauseTeam(req.params.teamId)
      res.json({ success: true })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // GET /api/teams/:teamId/triggers — list a team's triggers
  app.get('/api/teams/:teamId/triggers', async (req: Request, res: Response) => {
    try {
      const service = getServiceOrFail(res)
      if (!service) return
      res.json({ success: true, data: service.listTriggers(req.params.teamId) })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/teams/:teamId/triggers — create/update a trigger (body: { trigger, triggerId? })
  app.post('/api/teams/:teamId/triggers', async (req: Request, res: Response) => {
    try {
      const service = getServiceOrFail(res)
      if (!service) return
      const { trigger, triggerId } = req.body as { trigger?: TeamTriggerInput; triggerId?: string }
      if (!trigger || typeof trigger !== 'object') {
        res.status(400).json({ success: false, error: 'Missing required field: trigger' })
        return
      }
      res.json({ success: true, data: service.setTrigger(req.params.teamId, trigger, triggerId) })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/teams/:teamId/invite — mint an office invite (control-plane).
  // Remote-control scoped (PIN), NOT in the office-member allowlist — this
  // generates a credential and must not be reachable by an office member.
  app.post('/api/teams/:teamId/invite', async (req: Request, res: Response) => {
    try {
      const { ttlMs, scope } = (req.body ?? {}) as { ttlMs?: number; scope?: OfficeScope }
      res.json(await generateTeamInvite(req.params.teamId, ttlMs, scope))
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // DELETE /api/teams/:teamId/invite/:jti — revoke an office invite (control-plane).
  app.delete('/api/teams/:teamId/invite/:jti', async (req: Request, res: Response) => {
    try {
      res.json(revokeTeamInvite(req.params.jti))
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/teams/:teamId/join — join an office hosted elsewhere, bringing
  // local digital humans (control-plane). Mirrors IPC team:join-office so a
  // headless/remote-driven node can join over HTTP. NOT in the office-member
  // allowlist: this is reachable only by the node's own remote-control PIN — an
  // office credential gets 403 at the middleware. The :teamId path segment is
  // the target officeId; serverUrl + inviteToken come from the host's invite.
  app.post('/api/teams/:teamId/join', async (req: Request, res: Response) => {
    try {
      const { serverUrl, inviteToken, bringAppIds } = (req.body ?? {}) as {
        serverUrl?: string
        inviteToken?: string
        bringAppIds?: string[]
      }
      if (typeof serverUrl !== 'string' || !serverUrl) {
        res.status(400).json({ success: false, error: 'Missing required field: serverUrl' })
        return
      }
      if (typeof inviteToken !== 'string' || !inviteToken) {
        res.status(400).json({ success: false, error: 'Missing required field: inviteToken' })
        return
      }
      if (!Array.isArray(bringAppIds) || bringAppIds.length === 0) {
        res.status(400).json({ success: false, error: 'Missing required field: bringAppIds' })
        return
      }
      res.json(await joinTeamOffice({ officeId: req.params.teamId, serverUrl, inviteToken, bringAppIds }))
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // POST /api/teams/:teamId/leave — leave a joined office (control-plane).
  // Mirrors IPC team:leave-office. PIN-only, same as join. Like the IPC, an
  // optional `appIds` list makes only those members leave; the node stays.
  app.post('/api/teams/:teamId/leave', async (req: Request, res: Response) => {
    try {
      // An unparsed body is not an empty selection: only a truly bodyless
      // request or an explicit {} can withdraw the whole node.
      const bodyless = !req.headers['transfer-encoding'] && !Number(req.headers['content-length'])
      const selection = leaveSelection.safeParse(bodyless && req.body === undefined ? {} : req.body)
      if (!selection.success) {
        console.warn('[HTTP] Refused malformed office leave request', { officeId: req.params.teamId })
        res.status(400).json({ success: false, error: 'Expected an empty object or a non-empty list of member appIds.' })
        return
      }
      res.json(await leaveTeamOffice(req.params.teamId, selection.data.appIds))
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // GET /api/teams/:teamId/federation/presence — read-only node presence +
  // authority view for an office (control-plane / observability). PIN-only:
  // NOT in the office-member allowlist. Returns null data when the office is
  // neither hosted nor joined on this node.
  app.get('/api/teams/:teamId/federation/presence', async (req: Request, res: Response) => {
    try {
      const manager = getFederationManager()
      if (!manager) {
        res.status(503).json({ success: false, error: 'Federation is not yet initialized. Please try again shortly.' })
        return
      }
      res.json({ success: true, data: manager.getOfficePresence(req.params.teamId) })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })

  // DELETE /api/teams/:teamId/triggers/:triggerId — remove a trigger
  app.delete('/api/teams/:teamId/triggers/:triggerId', async (req: Request, res: Response) => {
    try {
      const service = getServiceOrFail(res)
      if (!service) return
      service.removeTrigger(req.params.teamId, req.params.triggerId)
      res.json({ success: true })
    } catch (error) {
      res.json({ success: false, error: (error as Error).message })
    }
  })
}

const POLICY_LIST_KEYS = new Set(['allowedTools', 'allowedSkills', 'bashRules', 'allowedUserMcp'])
const POLICY_FLAG_KEYS = new Set<string>([...CAPABILITY_MCP_TOGGLES.map((toggle) => toggle.key), 'allowCollaboration', 'allowChecks'])

/**
 * A delegated policy is persisted as sent and later read as permissions, so a
 * field the readers do not know, or one of the wrong type, is refused here
 * rather than stored.
 */
function isDelegatedPolicyShape(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  return Object.entries(value).every(([key, field]) => {
    if (POLICY_LIST_KEYS.has(key)) return Array.isArray(field) && field.every((item) => typeof item === 'string')
    if (POLICY_FLAG_KEYS.has(key)) return typeof field === 'boolean'
    return key === 'bashScope' && (field === 'full' || field === 'listed')
  })
}
