# apps/team -- Design Decisions

> Module owner: apps/team
> Status: Implementation (data layer)

---

## 1. Module Role

Persistence and lifecycle service for the Digital Team feature. Peer of `apps/manager`.

Owns team persistence and migrations. The `service.ts` facade handles creation,
membership, lead provisioning and task projections; execution is delegated to
the injected `runtime/team` contract. The coordination kernel consumes the store
through its exported contract.

Publication ownership rules are supplied by the engine-independent
`@hello-halo/agent-sdk/collaboration` library through the public `artifact-refs`
facade. The team store remains authoritative; the library stores no mirror of
published refs and imports no Halo application code.

A team's own task list reads `listConversations(teamId, query?)`. With no query it
returns every task, as before; `epochIds` (at most 100) reads just those, which is how
a list re-reads the one task an event names instead of the whole list; `limit` with
an optional `cursor` (`<lastActivityAt>:<epochId>` of the last row) pages it newest
first for callers that do not need the whole list at once. The response stays a bare
array.

With `sidebar: true`, `listNativeTasks` groups IM and scheduled runs separately,
including schedules a person continued. Only the first ordinary page includes
per-team counts and heading states. Each `source` has its own attention-ranked
cursor, with the same space and `mine` rules. `sidebarExcludeOrganized` filters
both source queries against the current owner's assignments, pins and hidden
rows via the read-only `conversation-organization/queries` projections in the
same app database. Explicit exclusions and read markers still travel in the
owner-only POST body, not in a URL. SQLite aggregates metadata
using partial indexes (v34); only requested rows receive full projection. Exact
sidebar IDs also resolve those sources, independently of exclusions.
Quick jump and bulk filing use `sidebarCandidates` to page both sources by
recency under `mine`, without expanding groups or recomputing headings.
`sidebarTeamIds` narrows heading updates within the same visible teams, never
ordinary rows. `sidebarSourcesOnly` skips ordinary rows for work pulses and
read or filing changes. An updated team's open groups refresh even when its
counts are unchanged; unrelated teams keep their pages and in-flight reads.

Without grouping, `listNativeTasks({ spaceId, limit, cursor })` returns a bounded,
recency-ordered page of native conversation metadata for persistent teams. A run
joins it once a person has written into it: the first human turn stamps the epoch's
`first_human_turn_at` (schema v27), publishes the epoch row so replicas carry the
stamp (earliest wins, a null never clears it) and emits a team update; the list
query and its partial index share one predicate. IM chats are answered in their IM app, so
their projection stays read-only; runs are writable in place. Hosted teams use their owning space; joined teams qualify through a local member
installed in that space. The cursor is scoped to that space and ordered by last
activity plus epoch id. Page projection reads only selected-epoch statistics,
without transcripts or artifact counts. This is separate from the workbench's
complete per-team list. IPC and remote HTTP expose the same service contract.

`inspectNativeTasks` checks explicit team and epoch pairs against the same
workspace and source predicates, without the recent-participation window or
work projection. It counts only local pending decisions for current members.
`onTeamDissolved` confirms deletion; `onJoinedOfficePurged` only signals that
the local copy disappeared, since leaving an office has the same effect.

Only an explicit connection test requests `team:check-models`. The member's
machine checks its saved model with fixed input and no tools. Concurrent checks
share a request. On writable tasks, a successful check clears execution alerts
through the verified failure, just like a clean retry. Neither confirms delivery
of earlier messages. A failed check leaves the alert open. The check never
restarts work or changes the original execution result.

For the task panel, `attentionSince` narrows `mine` to candidates before paging:
local questions, busy work, failures and newly updated or finished tasks. Sparse
indexes on failures and finishes (v30) keep older exceptions reachable. The
client advances its checkpoint only after the last page and keeps IDs of unsettled
and unread work for targeted reconciliation. Replicated changes also qualify by
local arrival time, independently of peer clocks. The latest arrival per task is
stored in the same transaction as the epoch (v31), never sent to peers, and
queried by team and checkpoint. Replaying identical state does not advance it.
There is no historical backfill: earlier arrivals have no known local time.
Work pulses with known task IDs and individual failures refresh only those IDs
under `mine`; membership changes and unscoped events reconcile the full selection.
The client saves its baseline when a team first appears. Read times do not expire
independently of that baseline, which would mark settled work unread again.

Optional `epochIds` resolves persisted pins independently of the recency page,
using the identical local/joined, native, non-ephemeral scope. It accepts at most
100 nonempty string IDs, cannot accompany a cursor, and returns `nextCursor: null`.
An empty array resolves nothing; missing or out-of-scope IDs are omitted. The
normal bounded limit still applies (default 30, maximum 100); pin refreshes use
`limit: 100`. HTTP encodes `epochIds` as a JSON query array. Filtering occurs in
SQL before the candidate limit, so old pins do not require scanning recent pages.

`scope: 'mine'` narrows the recency page to what concerns the viewer, again in
SQL before the candidate limit so other people's tasks cannot crowd a page. A
task qualifies when the viewer started it (`task_created_by`), a decision awaits
the viewer on it (ids taken from the in-memory pending list), it predates
creator tracking in a team with no other person's members, or one of the
viewer's digital humans took part and it moved within the last 7 days. Running
tasks fall inside that window because a turn stamps `last_activity_at` on entry.
`startedBy` carries the starter's display name when the entry member belongs to
someone else. Pin lookups by `epochIds` are never scoped.

The store does not execute agents, route messages or own transport handlers.
Business rules live in the service; live coordination belongs to `runtime/team`.

The global team directory selects standing teams in storage before projecting
membership and status. Temporary collaboration remains persisted for its source
conversation, history and explicit saving, but is not a discoverable team. The
assistant HTTP listener also refuses temporary team IDs across the management
routes; source UI routes remain available to the owner's clients.

Persistence depends on `platform/store`. The service receives manager and runtime
behavior through injected contracts; provisioning and artifact services are
lower-tier dependencies. Runtime execution must not move into transport.

`lead.ts` (`buildLeadSystemPrompt` + `provisionLeadSpec`) also lives here: the
lead app spec is side-effect-free provisioning data the service installs, so it
belongs in this layer rather than in `runtime/team` (keeping the service free of
an upward runtime dependency). Live turn mechanics remain in
`runtime/team/team-prompt.ts`.

---

## Work admission

A standing goal is optional. Creating an AI-sourced team without a goal and without
an explicit member proposal provisions its lead only; blank-goal proposal requests
return no roles without calling a model. Concrete work may later add collaborators.

`runTeam` accepts an explicit instruction or falls back to the standing goal. If
both are absent, it refuses before execution. It returns `{ epochId }` so callers
follow the work they created instead of guessing from `currentEpochId` or recency.
Manual work can overlap; automatic triggers retain their existing overlap guard.

Only the failed member's owner may dismiss a task alert. The list projects
`canIgnoreFailure` for that owner; the service resolves the failure and current
membership again on write, including temporary members of that task. An
undelivered message belongs to its intended recipient. Model checks require a
local standing member and validate the entire selection before probing anyone.
Only the resulting recovery decision is shared, not the check itself.

## 2. Table Ownership

All team tables live in the shared app-level database (`halo.db`), versioned
under the isolated migration namespace `app_team`.

| Table | Grain | Lifetime |
|-------|-------|----------|
| `teams` | one row per team | long-lived definition |
| `team_members` | (team_id, app_id) | long-lived definition |
| `team_participants` | one temporary identity in one epoch | retained with its work; separate from standing membership |
| `team_edges` | (team_id, from, to) | long-lived definition (structured mode only) |
| `blackboard_tasks` | one row per task | per-epoch; retained after seal for history |
| `blackboard_findings` | append-only | per-epoch; retained after seal for history |
| `team_activity` | append-only | Per epoch; retained after seal. A shared `decision` with null status references the failed activity by `refId`. Manual dismissal (`failure-ignored:<refId>`) retires that member’s alerts through the referenced failure, not through click time. A successful model check or clean retry (`execution-recovered:<refId>`) retires only execution errors and timeouts through that failure. History keeps the failure, excludes the control row, and never treats it as an answer or a successful execution. |
| `team_epochs` | one row per run OR conversation, including business task metadata | retained for history; resource teardown does not imply business completion |
| `team_epoch_arrivals` | latest local arrival per replicated task | local-only; removed with the epoch or team |
| `team_triggers` | one row per trigger | long-lived definition |
| `team_checks` | one row per periodic check | per-epoch; deleted when its epoch ends |
| `team_tool_audit` | append-only | local-only; pruned by age, never replicated |

Not a table: `team-retained-duties.json` beside `halo.db` (see "A duty outlives
leaving a joined team").

Epoch-scoped rows are never auto-deleted on seal — they remain as the durable,
observable record of a run (技术 §8.2 persistence layering).

### Member-private scopes

An ephemeral collaboration whose coordinator conversation parses as a team session
is internal work owned by that exact member session. It has a separate team and
epoch, never adds participants to the parent's shared roster, and cannot be saved
as an explicit team. Source conversation keys provide the discriminator; no schema
migration or public participant purpose field is needed. Ordinary source-chat
collaboration and existing standing teams keep their shared behavior.

Usage attribution captures an already active local execution when it delegates.
`participant-service` keeps up to 2,048 recent assignment receipts keyed by request
and checked against the exact child session. A receipt identifies the direct
parent execution, root activity and original team work, not the latest sender.
Clearing the ledger invalidates receipts; eviction or restart loses the evidence.
Nothing is written to the participant's execution record, replicated or used for
permission decisions.

Team and member rows independently preserve explicit naming (`owner_named`, v35).
Some databases recorded those flags instead of the v30 task attention indexes
or the v34 sidebar and decision indexes. Migration 35 adds only missing indexes
and nullable flags, preserving recorded choices and leaving unknown names unverified.
Only the owner transport can attest an explicit input; assistant and office
requests cannot. Saved collaborations may inherit a request as a label. Neither
saving such a label nor echoing an unchanged name in a settings update proves it.
A member following an owner rename inherits the proof only for the exact name,
not an automatically disambiguated one. Unverified renames clear the flag in
the same write. Legacy rows and replica imports start unverified. The store binds
the flag to the exact in-memory row projection for `reporting-name.ts`; no
serialized team or member can supply it. Removing the row removes the flag.

The local owner can read the private scope through its parent member session;
remote members cannot. `disposePrivateCollaborations(teamId, epochId?)` removes
these scopes recursively through the normal dissolution path. Parent-epoch
closure calls it before releasing the parent, and team dissolution covers every
epoch, including removed members. Failed closes retain rows and leases for retry;
the shared workspace release keeps dirty checkouts and independent installed people.
Workspace deletion uses `dissolveTeam(..., { preserveInstalledMembers: true })`
after its scoped allocation/engine barriers; the option propagates to private
scopes and skips orphan app removal. Normal explicit team deletion retains its
existing orphan-cleanup behavior.

Only a failed create with no execution or roster publication can discard its
snapshot or ordinary draft without a usage name barrier. Saving links the new
team to its source before publishing the team and its roster. A link failure
therefore uses the same guarded creation rollback.

When a private assistant has stopped but its name cannot be removed, keep its
records for retry. This does not prevent the parent task from closing; permanent
parent deletion still requires every descendant to be removed.

Deletion fences admission and cancels requests without sealing business epochs.
Both host dissolution and joined-office cleanup await descendant disposal, then
call `TeamRuntime.closeEpochResources` for every epoch, including closed history
from a failed attempt. Cleanup failure preserves epoch fields, summaries, outcomes
and task metadata unchanged for retry. Reachable remote owners are stopped with a
bounded worker pool before dissolution is published; an unreachable owner
(including a disconnect during stop, judged by the stop path's own
offline/suspect/unrouted rule) is logged and does not block local deletion. A
reachable owner's stop error or a local resource-close error still prevents
deletion.

### Temporary work participants

`participants.ts` owns the indexed participant repository, initialized on first
use. Its public record identifies the work, creator, addressing name and owning
node. Local execution configuration is stored separately: model selection,
engine, environment, assignment and permission floor never appear in a public
participant projection. A remote record cannot install local execution settings.

Space chats, digital-human chats and team members creating private assistants
use the requested trimmed name (or `collaborator`) and keep an independent
stable handle. Creation refuses `lead`, `all` and addresses already used in the
collaboration receiving the assistant. It never checks the parent's shared
team roster. The check runs before allocation and again before insertion; a
late conflict returns the workspace and slot. Automation and channel sessions
keep suffixed names. Existing records and addressing rules stay unchanged; in
particular the team member still uses the original handle for a private assistant.

New local execution records also retain the direct parent's normalized
`inheritedReasoning`. Advanced model selections additionally retain the SDK's
versioned `modelBinding`; neither field enters participant replication. Missing
reasoning on legacy records keeps legacy restoration, while explicit bindings
restore their original logical account/group and model strictly.

Standing membership queries remain unchanged without an epoch argument. Scoped
queries combine the standing roster with that epoch's participants; a different
or missing epoch never exposes them. `work-members.ts` owns this projection and
creator-based contact inheritance. Ambiguous names are refused, while stable
identity handles remain addressable. Delegation cannot create a new standing
contact edge.

Participants do not install Apps or enter the people directory. The runtime
adapts a local execution profile to the existing app-chat executor. Keeping a
participant record does not keep an engine session alive or grant personal memory.

Explicit workspace maintenance uses `participants.listLocalExecutions` and
`ParticipantService.beginMaintenance`; neither query participates in startup or
roster projection. The lease fences only selected local identities and their
source-private descendants, aborts admitted workspace allocations and waits for
creation chains before returning the final actor set. Engine-turn and transcript
flush remains the caller's runtime responsibility. Failed stops or allocation
cleanup prevent relocation. Release removes admission fences but does not revive
cancelled requests. Shared epochs, unrelated members and remote profiles remain
unchanged. App-backed private scopes rehome `owningSpaceId` in the caller's
transaction alongside their owner-only execution profiles.

### Member-owned columns (v10, extended in v13)

Four `team_members` columns are written by the member's OWNER and by nobody
else:

- `duty` — what the member is responsible for **in this team**. Office-shared:
  teammates read it in full (roster snapshot + `member_profile` replication). It
  is the ONLY home for that text: an AI-proposed member's `responsibility` seeds
  this column and is deliberately kept out of the app spec it provisions, since
  a copy frozen in the system prompt could never be reached by the owner's later
  edits and would leave the member holding two conflicting job descriptions.
- `delegated_policy_json` — what a request from another machine may make it
  do. **Never replicated**: it guards one person's machine, so only that machine
  needs it. The owner's own digital humans are never held to it. How it reads is
  the runtime's (see `apps/runtime/team/DESIGN.md`): NULL, or a policy granting
  everything (`grantsEverything`), lends a colleague's request the owner's own
  reach; anything else is read strictly. The settings screen shows exactly that
  reading.

  A team **crosses machines** once it was joined from elsewhere, holds a member
  from another machine, or an invite to it was ever created — revoked or
  expired ones too (`crossesMachines`, projected as `TeamDetail.crossesMachines`;
  the invite ledger is injected as `hasIssuedInvite`). Every member of this node
  that becomes reachable from another machine is given a policy someone chose:
  the first invite saves the screen's answer (read-only by default) for every
  local member once the call that may create the link returns, unless it
  answers that it created none (Remote Access off; `first-invite.ts` in the
  renderer); joining saves it for the brought members, whose rows
  `materializeJoinedOffice` first writes read-only so the moment between join
  and that save lends nothing; a member added to a team that already crosses
  machines carries the answer chosen while adding
  (`TeamMemberInput.delegatedPolicy`), or read-only when none was given — the
  lead prepared while saving or repairing a collaboration included
  (`startingDelegatedPolicy`).

  Rows written before these writes existed keep what they hold, NULL included:
  on a team that already crossed machines that NULL lends a colleague's request
  everything, which is what the settings screen shows. Nothing rewrites them
  without the owner — an invite on such a team saves only an answer the owner
  clicks.
- `accepts_checks` — the single bit of that policy other nodes do need, so a
  teammate is refused a periodic check early and readably instead of at the far
  end. Derived from the policy on write.
- `awaiting_decision` (v13) — the member asked its own person something and is
  waiting. The question is answerable only on the owner's machine, so without
  sharing this the rest of the office reads the member as idle and the work looks
  stopped rather than blocked on a human. Written only by the owning machine, and
  DERIVED rather than pushed: the runtime recomputes it from the persisted
  escalation at every team turn end, when an answer is recorded, and at startup
  (`orchestration.reconcileAwaitingDecision`) — a mark written only where an
  escalation is routed missed every turn path that does not route one. Projected
  into the member's roster status as `waiting_user`, office-shared through
  `member_profile`, and persisted because an unanswered question outlives a
  restart. The request and answer are paired append-only `team_activity` records
  sharing the escalation id. This gives every teammate the task and question
  context without making the local activity entry or answer control portable.

`materializeJoinedOffice` replaces the roster wholesale (the authority is the
single writer) but exempts these for members owned by THIS node: a snapshot
taken before the owner's latest edit reached the authority must not undo it.

### A duty outlives leaving a joined team

Leaving a team hosted elsewhere deletes this node's rows for it, and the host
removes the members' rows on its side; the duty lived only there, and a member
without one is mute. So whenever members of this node leave — all of them
(leaving the team) or one (taken out while the rest stay) — the controller
keeps each one's duty (`retainMemberDuties`): before a leave, and once a
withdraw was sent (a refused one keeps nothing). Entries are keyed by (team id,
app id): the team id is the office id, which every invite to the same team
carries again, so a different team with the same name never inherits one. An
empty duty keeps nothing and forgets an entry kept before.

Invariant: while a member still has a row, its entry (if any) follows the row —
`updateMemberFields` rewrites it on every duty write that changed a row, and an
empty duty forgets it. An entry and a row coexist only while a removal is on
its way or after one never arrived; nothing new is kept by an edit.

`materializeJoinedOffice` gives a kept duty back to a member of this node that
enters the office with no row here, consumes it, and returns those members
(`dutiesRestored`) so the owner publishes the profile (`member_profile`) — a
rejoin brings no duty, the join request carries none. Only the owner writes a
duty and the entry followed the row until it left, so the kept copy is never
older than one the office may still hold, and it wins. A member in the
caller's `departed` (it left during this joining; federation DESIGN) has not
re-entered: a roster still listing it is behind, so its entry is neither given
back nor used up. Kept only for exits this node starts: a host's removal keeps
nothing, as before. A team never rejoined keeps its entries — one per member
that left with a duty.

They live in `team-retained-duties.json` beside `halo.db` (`retained-duties.ts`;
an in-memory database keeps them in memory), not in a table: a migration copies
the whole database on every machine's first start and stops older builds that
share the data folder from opening it, which a few entries written on leaving
do not justify. Read on first use (entries of the wrong shape are skipped and
logged), written through on every change.

### Roster reporting

`teams.roster_revision` (v29) supports the team-usage reports. The revision is
persisted and advances only when the locally hosted authority actually reports a
roster-affecting change, so a restart never resets it and a joined replica never
edits it. `roster-reporting.ts` owns paging (50 members per event, an empty
roster is one page), the summary counts product channels may receive, and the
dissolve report emitted only after `deleteTeam` succeeded. There is no old-team
baseline: an existing team enters the report on its first roster change. The
roster page idempotency key includes the authority term; see
`services/analytics/DESIGN.md`. The service receives reporting as injected
callbacks (`reportRoster`, `captureDissolvedRoster`); bootstrap supplies the
implementation. The store and service use only the dependency-free naming
contract, never the event pipeline or its delivery policy.

Only a formal team's name may leave through telemetry. Run and communication
events read it through `reportingTeamName`, which returns undefined for an
ephemeral collaboration: its counts remain, but the delegation-derived display
name never leaves the process. Per-message communication is kept for the
authorised collector; product channels already receive the existing
`message.sent` / `message.received` events for the same human-facing chats.

### Schema notes / deviations from 技术 §8.2

- `is_system_coordinator` (v16) identifies the dedicated coordinator created
  with a team. It is independent of `is_lead`: an existing human promoted to
  lead stays in the personal directory. The local summary projects this bit;
  joined snapshots retain the owning node's value. Legacy recovery requires
  AI provisioning provenance plus the exact system-generated prompt, author
  and description. Ambiguous/custom legacy records stay visible.

- `team_members` carries an extra column `ai_provisioned INTEGER NOT NULL
  DEFAULT 0`, present in the frozen `TeamMember` contract but not shown in
  §8.2. It marks members whose app was auto-created for this team (AI sourcing)
  so the service can clean up orphans on dissolve or removal. Only a local app
  in the team’s owning space and not shared with another team when removal is
  requested can be deleted. Cleanup rechecks space and references after sessions
  stop; a change can spare a member, never add one to the deletion. Manual
  members and all spaces are kept. A legacy per-member space
  has no ownership record distinguishing it from a user-selected destination;
  both the member and its space are retained.
  Dissolve also removes the team folders of every epoch the team had
  (`runtime.teamFolders.remove`, see `apps/runtime/team` DESIGN), reading the
  epoch ids before the team row goes.

- `teams.ephemeral` + `teams.coordinator_conversation_id` (v18) mark a
  TEMPORARY SPACE COLLABORATION: a team the space agent assembled for one
  piece of work, coordinated by the space conversation itself rather than a
  lead app. Its `lead_app_id` holds the coordinator SENTINEL
  (`spaceCoordinatorAppId(conversationId)`, `shared/apps/team-types`), which
  also occupies a member row (`member_name = 'coordinator'`, `is_lead`,
  `is_system_coordinator`, `ai_provisioned = 0` so dissolve never tries to
  uninstall an app that does not exist). It is named, once, after the space
  conversation's title, falling back to the first collaborator's brief when the
  conversation has none; the name is also the collaboration room's label.
  Consequences the code keeps:
  - the sentinel has no app record, so anything keyed on "the app's space"
    reads the team's `owning_space_id` for it instead (`listArtifacts`, and the
    runtime's `createMemberWorkDirResolver`).
  - `listTeamItems` selects standing teams only. The exclusion rule in
    `shared/apps/people-directory.ts` hides people who belong only to temporary
    collaborations from the people directory, digital-human pickers and the
    conversation tool that lists digital humans. App list and detail APIs keep
    those records with `collaborationOnly: true`. Local membership edits reuse
    `app:list_changed` only when a digital human crosses that visibility boundary.
    One collaboration exists per conversation (`getCollabTeamByConversation`).
  - Saving snapshots configuration into a separate ordinary team with a real
    lead. Temporary participants become newly installed members; existing installed
    members are reused. It copies configuration and duties, never epochs,
    messages, checks, findings or current work. The original collaboration stays
    ephemeral and keeps its original coordinator. A local `saved_team_id` link
    makes repeated saves idempotent; deleting the saved team clears the link.
    Temporary and persistent team names have separate uniqueness namespaces.
  - Source coordinator identities never enter the saved team's roster or the
    federation contract. All peers continue using the existing single-lead
    protocol. No per-task coordinator selection or protocol upgrade is needed.
  - Legacy persistent teams still pointing to a source coordinator are repaired
    once when their owner opens or explicitly uses them: prepare a real lead,
    remove the sentinel membership and unbind the old conversation atomically.
    Existing history and invitations stay. Live legacy migration is out of scope;
    repair checks live source-conversation and member occupancy before preparing
    the lead and again before committing. Busy work defers repair without changing
    the source; an idle, unclosed task record does not prevent recovery.
    Source-task history is read-only even if never sealed. The conversation
    projection, app send/inject and member-direct send share this rule;
    history reads and stopping remain available. Repair failure preserves
    the existing team. Joined copies never repair somebody else's team; their
    detail names the responsible owner so the UI does not ask the reader to update.
  - Published outputs are projected from findings and task results, independently
    of the current roster. Removing a publisher cannot hide its earlier files;
    opening still requires a known local producer or the existing owner fetch.
    `listOutputs` pages the same projection team-wide (one row per epoch and
    ref, at its latest declaration, newest first) for the team page's Outputs
    panel; a narrow reader is filtered to its visible producers in SQL so
    totals and pages stay consistent. Time (`since`) and text filters also
    apply in SQL after the latest-declaration grouping; text matches the
    ref's file name and member names, while task titles, derived in the
    renderer, arrive as `textEpochIds`. Remote title searches send the IDs in
    the body of an internal POST to avoid truncating matches to fit a URL.
    Both routes derive producer visibility from the caller, never the body.
  - The first `spawn_agent` lazily ensures the conversation's scope, then adds
    a participant. The host captures the source model, engine and effective
    permissions; the model supplies only its assignment and optional name or
    workspace isolation. No goal or team choice enters the tool contract.
  - Temporary participants live in `team_participants`, scoped by team and
    epoch. Private execution profiles stay on their owner node; shared records
    carry identity, role and placement only. They are not installed apps, never
    receive personal memory, and cannot be triggered through app management.
    Runtime activity references execution actors so their reports and decisions
    remain durable without an installation record.
  - Its conversation epoch is keyed `space:{conversationId}` and does not
    occupy `current_epoch_id`. Idle engine release preserves the participant's
    identity and history. Stopping cancels the current request; it does not
    complete a business task. Explicit archive/clear remains a host operation.
    The epoch projects as `kind: 'collab'` (`epoch-label`).
  - `openConversation` refuses an ephemeral team: the collaboration works in ONE
    conversation, so a second one here would be a context nobody coordinates and
    that `getCollabForConversation` could not find again. Saving the team is what
    makes separate tasks possible.
- Business task metadata is stored on `team_epochs`; see the task lifetime contract below.

---

## 3. Store Method Catalog

`TeamStore` (prepared statements, synchronous). Grouped by table:

- **teams**: `insertTeam`, `getTeamById`, `listTeams`, `listTeamsBySpace`,
  `updateTeamFields` (partial: name/goal/strategy enums), `updateTeamStatus`,
  `updateTeamLeadAppId`, `updateTeamCurrentEpoch`, `deleteTeam`.
- **team_members**: `addMember`, `removeMember`, `listMembersByTeam`,
  `getMemberByName` (team-unique addressing lookup; also answers a renamed
  member's former names until restart), `renameMember`, `getMember` (by app id),
  `listMembersByAppId` (cross-team membership lookup), `updateMemberFields`
  (partial: duty / delegated policy / accepts-checks), `setMemberLead`,
  `setMemberScope`. A member name is set at join; afterwards only a rename of
  the digital human changes it (`appManager.onAppRenamed` → `followAppRename`):
  names derived from the app name follow, names chosen for the team stay, only
  the owning node renames, and a joined office carries it to the authority as
  `member_profile.memberName`, whose roster then brings it to everyone.
- **joined offices**: `materializeJoinedOffice` (wholesale roster mirror;
  returns the members whose kept duty it gave back; optional `departed`),
  `purgeJoinedOffice`, `retainMemberDuties` (see "A duty outlives leaving a
  joined team").
- **team_edges**: `replaceEdgesForTeam` (transactional clear + re-insert),
  `listEdgesByTeam`, `isEdgeAllowed(from, to)` (structured-mode permission).
- **blackboard_tasks**: `insertTask`, `getTaskById`, `updateTask` (partial
  patch by id), `listTasksByEpoch`, `listTasksByTeam`.
- **blackboard_findings**: `insertFinding` (append-only), `listFindingsByEpoch`
  (ordered by created_at then rowid for stable append order).
- **team_activity** (v12): `insertActivity` (append-only AND idempotent by id —
  `INSERT OR IGNORE`, since the same immutable row arrives twice on the
  replication paths), `deleteActivity` (shadow-write rollback / snapshot
  reconcile), `listActivityByEpoch`, `listActivityByTeam` (replication snapshot).
  There is deliberately no "has this been answered?" query, and no derivation of
  one either: a successful reply is a fresh `message` act with its own correlation
  id, never a `reply` act, so these rows can show that a message FAILED but never
  that one was answered. Do not build "is this still waiting?" on top of them.
- **team_tool_audit** (v17): `insertToolAudit` (append-only, idempotent by id),
  `listToolAudit` (newest first, optionally one member), `pruneToolAudit`.
  The one table here that is NOT office state: it records what a member did on
  THIS machine while somebody else drove it, which is a fact about the owner's
  computer rather than about the office. So it is absent from the replication
  snapshot, absent from the office-member HTTP allowlist, and read only over
  desktop IPC — replicating it would hand every teammate a map of the owner's
  filesystem. It is the counterpart to `delegated_policy_json`, and stays local
  for the same reason.
- **team_epochs**: `insertEpoch`, `getEpochById`, `endEpoch` (seal),
  `touchEpoch` (stamp `last_activity_at`, monotonic), `listEpochsByTeam`,
  `getCurrentEpochForTeam` (open epoch, or null when idle).
- **team_checks**: `upsertCheck` (idempotent whole-row — the row is office-shared
  and later writes win), `getCheckById`, `deleteCheck`, `listChecksByEpoch`,
  `listChecksByTeam`, `listAllChecks` (boot rehydration),
  `deleteChecksByEpoch` (returns the removed rows so the caller disarms alarms).

Partial updates (`updateTeamFields`, `updateTask`) build the SET clause from
only the supplied fields and always bump the relevant timestamp; omitted fields
are preserved.

---

## 4. Concurrency

No in-process locking is required, by construction:

- Team/task/epoch writes target a single primary key; member/edge writes target
  a composite primary key. Different actors writing the blackboard never touch
  the same key (tasks are owned by id; the lead creates, the assignee updates
  its own row).
- Findings and activity are append-only — every write is a fresh row, so
  concurrent appends never clobber each other. Activity goes further and is
  idempotent by id, because the replication plane can deliver the same immutable
  row twice (an author's optimistic copy echoed back, or a catch-up replay).
- This mirrors the product trade-off of not introducing file locks or heavy
  concurrency control (技术 §6). better-sqlite3 + WAL (configured by
  platform/store) serializes the single writer safely.

---

## 5. Initialization

`initTeamStore({ db })` (synchronous): gets the shared app database, runs the
`app_team` migrations, constructs the `TeamStore`, and stores the singleton.
`getTeamStore()` returns the singleton or null. `shutdownTeamStore()` clears the
singleton (SQLite connections are owned by platform/store).

Bootstrap wiring (a later task) calls `initTeamStore({ db })` after `initStore()`
in `bootstrap/extended.ts`, alongside `initAppManager({ db })`.


## Task persistence and lifetime

A workbench task currently has exactly one epoch. Its title, creator, entry member,
completion status and update timestamp live on `team_epochs`. `TeamWorkItem` is a
projection of those columns, with `id === epoch.id`; it is not an independent
identity and does not imply a one-to-many execution model. Reusing the existing
context after a resource pause needs no additional identity or satellite table.

Migration 14 introduced a satellite table during development. Migration 15 moves
that data onto the owning epoch and removes the table. Existing history and known
creators are preserved; unknown creators remain unknown. New native tasks record
the bootstrap-injected stable viewer identity. The service owns viewer relationship
projection; renderer preferences cannot grant ownership or access.

The optional `workItem` snapshot travels inside the existing epoch replication
envelope. Creation and replica apply are transactional. A missing snapshot does
not erase newer business metadata; timestamp guards reject stale updates.
Malformed business metadata cannot abort application of an otherwise valid epoch
replication record.

Resource sealing (`stopped`) preserves the task and can resume its existing
context. Manual archival records `ended` independently of messages and board
progress. A human follow-up reopens work and clears `task_ended_by`; a background
wake cannot unarchive it. The ordinary archive route keeps its existing office
scope. Only the host can confirm cleanup for a recorded end, and that check is
unavailable to office-member credentials. Cleanup withdraws pending decisions even when stopping a child
fails. Concurrent checks share one teardown. A retry for a recorded end must
match its timestamp so it cannot close reopened work. A resource-only stop
keeps pending decisions.
IM `/clear` uses a distinct terminal `cleared` reason: the next inbound message
creates a fresh epoch and model context. Looking up a task never wakes it.
Creating a native task always creates a unique chat key, including when an entry
member is specified; member selection is not a task identity.

The conversation list includes historical and current native tasks, reception and
automatic runs. Direct member channels remain addressable but are excluded from
the task list. Reception entries carry their serving member. List projections
use relationship and output metadata rather than materializing activity bodies.
Team cards use immutable creation order, newest first; runtime and decision
updates do not move cards under the pointer.

Rendering, navigation and audience rules are owned by
[`components/team/workbench/DESIGN.md`](../../../renderer/components/team/workbench/DESIGN.md).

The directory and app lists batch-read a membership projection with app and team
IDs, team names, and coordinator and temporary-membership flags. App details and
local membership edits use a targeted projection of only the app IDs and flags
they need for the visibility rule.


### Collaboration request ownership

`collaboration-requests.ts` stores host-issued request identities, per-source
associations, creation budgets and cancellation prefixes. Nested assignments share
the originating human request's budget. Cancelled branches remain cancelled after
restart; new human input receives a new identity. Request/controller bookkeeping
is private to its host and never enters public participant records or snapshots.

`participant-service.ts` admits allocation and continuation against those records.
A controller may interrupt only its current assignment. Sending a reply does not
transfer control, and queued model input does not seize an active human turn.
A stop leaves no lock: the next new request from anyone (person, lead, teammate,
check) becomes the member's work, while the stopped request and its descendants
stay refused. When the stop could not record a cancellation, a message from the
stopped work's request tree is refused only until the member takes new work or
Halo restarts; after that only recorded cancellations count. New work keeps the
controller recorded before the stop, so a member woken after a stop can be stopped
by the same controller as one that was never stopped; a sender becomes controller
only when it controls the member, and a person's own input clears the record.
An allocated identity survives uncertain publication or dispatch, so callers can
retry the same handle without creating duplicate collaborators. Local execution
profiles and workspace ownership stay separate from portable participant identity.

### Private collaboration source bindings

`source-bindings.ts` stores local routing and authority snapshots under immutable
request identities. An inherited request resolves its nearest bound ancestor;
revoked bindings cannot be replaced or revived through another branch. A host-only
parent-request argument permits a nested team-session return binding after checking
its request prefix, owner and scope; ordinary source bindings cannot change their
ancestor's source authority. Nested bindings preserve the parent request and local
recipient incarnation, and every return revalidates both. Channel
and app authority invalidations return only affected request IDs so the host can
cancel those exact requests without touching later human input. The table is
not part of participant or office replication, and it contains no message body.


`recipient-fences.ts` retains receiver incarnations independently of sender
request ownership for local private work and internal returns. Stop and clear
rotate them, preventing a late private result from entering a later assignment.
Ordinary cross-node messages retain the existing protocol and durable delivery;
they neither query nor transmit these host-local incarnations.
