# runtime/federation — Cross-Node Office Federation

Lets one node **host** offices it created and **join** offices hosted elsewhere,
so digital humans from different machines collaborate in one office. A peer of
`runtime/team` (the in-process coordination kernel) and `runtime/im-channels`:
this module owns the office **join handshake**, **presence** runtime, activity
**relay**, and the M2 **authority/replication/resilience** layer. It reads/writes
only through `TeamStore` + `FederationStore` (+ `AuthorityStore` for M2) and the
link; it never touches the team coordination kernel state.

## Layer position — downward-only dependency direction

```
runtime/federation  (this module)
  ├── may import: apps/team (TeamStore), apps/federation (FederationStore/AuthorityStore/OfficeScope),
  │               the `ws` npm library (a library, not the http tier)
  └── MUST NOT import: http/* (websocket.ts, auth/*, identity/*), bootstrap, services/*
```

Everything the module needs from the transport/identity tiers is **injected** by
`bootstrap/extended.ts` through `FederationManagerDeps`:

- host→joiner send + office-client listing (`websocket.ts` primitives),
- office-credential verification (`http/auth/office-credential`),
- local node id / display name / advertised URL (`http/identity`),
- the device-key auth-proof factory and gateway-announce signer (`http/identity`),
- run/roster/presence UI callbacks (mapped to `team:*` renderer events),
- the M2 owner-status / reassign / artifact / history hooks.

The cycle (federation needs transport primitives; transport routes frames into
federation) is broken by the module-level accessor `setFederationManager` /
`getFederationManager` in `manager.ts` (mirrors `setActiveTeamRuntime`).

## Two roles on one node

| | HOST role | JOINER role |
|---|---|---|
| Transport | inbound `federation` frames arrive on this node's WS **server**, routed here by `websocket.ts` → `handleHostInbound` | an outbound `WsFederationClient` connects to the host's server |
| Send | `hostSend(clientId, frame)`, nodeId→clientId resolved from a per-office map | frames ride the single upstream client link |
| Authority (M2) | this node is the office authority (term 0 on first host) | hot-standby; may be elected on host loss |

A node holds a `HostedOffice` per office it authorities and a `JoinedOffice` per
office it joined; both wrap a `Federation` (coordinator + link).

## Files

**Assembly & transport seam**
- `index.ts` — `createFederation(deps)` (coordinator over a link) + the
  `setActiveFederation` accessor and the module's public re-exports.
- `link.ts` — the `FederationLink` dumb-pipe contract
  (`send`/`broadcast`/`onMessage`/`close`) + the in-memory hub/link used by tests.
- `lan-mesh-provider.ts` — `LanMeshLink`, the production link whose outbound
  sender is **repointable** (the transport re-form seam) and whose `deliver`
  feeds inbound frames to the coordinator.
- `ws-federation-client.ts` — joiner-side outbound WS client. Thin transport
  (no join/presence semantics), exponential backoff, per-plane bounded queues
  (`plane-queue.ts`; control → stream → feed → artifact priority drain). A
  session the consumer marks refused (`markRefused`) sends nothing more, and if
  the far side ends it at once, the next connect waits the consumer's delay
  (`retryRefused` brings that forward). One the far side keeps open is pinged
  every 30 s; a ping still unanswered at the next one ends it.
- `plane-queue.ts` — the outbound queue both the joiner client and the gateway
  attachment use. Planes and their bounds come from ONE source,
  `src/shared/federation/planes.json`; the Go gateway's
  `internal/wire/planes_gen.go` is generated from it
  (`node scripts/gen-gateway-planes.mjs`; a guard test fails when it drifts).
  The `feed` plane carries transcript replication and board catch-up pages,
  bounded by count AND bytes, so a slow consumer backfilling history never
  crowds out a wake; ctrl-feed frames stay on `control`. The sender stamps
  `plane: "feed"` on the envelope because the relay does not read payloads.
- `gateway-attach.ts` — host-side **outbound** attachment to a federation gateway
  (one socket per hosted office) speaking the `gw:*` addressed vocabulary, so
  off-LAN members reach the office through the relay. Separate from the joiner
  client by design (addressed sends + attach state vs. un-addressed join client).

**Coordinator & protocol**
- `coordinator.ts` — all join + presence logic. Transport-agnostic; persists
  through `FederationStore` (office_nodes) + `TeamStore` (remote members). Owns
  the suspect/confirmed-offline presence FSM (monotonic silence clock, suspend-safe).
  Join admission mirrors the WS auth layer's **roster re-entry** rule: an
  unverifiable credential from an ALREADY-ADMITTED node (an office_nodes row
  exists; fromNode is session-proven upstream) is admitted as a rejoin — never a
  first admission, and never new members. A rejected join **latches** on both
  sides (every JoinReject reason is terminal for the request as sent), so the
  confirmed-offline recovery paths (heartbeat re-drive / rejoin nudge) stop
  instead of looping; an explicit `requestJoin` or an admitted join re-arms them.
- `wake-admission.ts` — binds a received wake to its authenticated office,
  roster members and exact team-session key before it can run or be forwarded.
- `protocol-m2.ts` — SSOT for M2 frame shapes, reject reasons and the version
  gate (`isSameProtocol`). The version itself is `FEDERATION_PROTOCOL_VERSION`
  in `src/shared/federation/protocol-version.ts`; see "Compatibility policy".
- `types.ts` — M1 frame shapes (join/presence/wake/turn-complete/stream-frames/
  roster) + frame-plane classification. `presence-constants.ts` — FSM thresholds.
- `deps.ts` — the `FederationStore` / `OfficeCredentialLike` structural contracts.

**Office-shared rows outside the board**

Some office-shared state belongs to the TEAM layer rather than the blackboard: a
member's owner-authored profile (`member_profile` — its team duty, whether it
accepts periodic checks, and whether it is waiting on its owner to decide) and
periodic checks (`check_upsert` / `check_delete`).
They ride the same single-writer log as tasks and epochs — `routeSharedWrite` is
the one implementation of "authority captures locally, joiner sends to the host,
a single machine needs neither" — but their apply is injected as
`applyOfficeState`, because it also has to arm or disarm a local alarm. The
member's *delegated policy* is deliberately NOT among them: it guards one
person's machine, so only that machine holds it; just the accepts-checks bit
travels, on the roster snapshot.

**Who may write what (`office-authority.admitMemberWrite`)**

A write from another node is admitted only for a member that node owns, resolved
from the AUTHENTICATED sender plus the author field the payload carries — never
from an unauthenticated claim. Two consequences worth stating, because both were
learned the hard way:

- *Every op that has an author must name it.* An op that carries none is refused
  outright on any node owning more than one member, non-retryably, and the writer
  silently rolls back a row its user already saw. `update_task` shipped without
  one, so a busy machine could not move a task it was working.
- *Some writes have no member author at all* (`NODE_SCOPED_WRITE_OPS`): a
  conversation's lifecycle (`epoch_upsert`) belongs to the node, and stopping a
  periodic check (`check_delete`) is explicitly allowed to anyone, so the row
  names people the stopping machine need not own. These are admitted per-node —
  the sender must still own a member allowed to make coordination writes, so a
  read-only participant gains nothing. A member rename carries an entire epoch,
  not permission to reopen work ended by hand. The authority merges the title
  into the sealed row and replicates that result. Only a write from the hosting
  node can resume it, including when an election moved authority elsewhere.

**The office record (`post_activity`)**

The record of what happened — who messaged whom, who answered, who moved a task
— replicates like a board row rather than as office state: its apply is a plain
insert into `team_activity`, with no alarm to arm. It must be office-shared
because a directed message exists nowhere else AS a message (only inside the two
transcripts it passed through, on machines that may differ), so a record true on
one node only would be worse than none. The rows are immutable — an answer is a
new row pointing back at the message it answers — so there is no update op,
apply is idempotent by id, and a rejected shadow write rolls back to a delete.
The catch-up snapshot carries the open epochs' recent rows (not per task,
because an epoch can consist entirely of messages); applying it only adds rows,
so a standby keeps the older record it already holds. The receipt for each member's
latest execution failure travels outside the recent-row limit so a reconnecting
standby can retire an older failure it still holds.

Protocol 4 peers that predate closing notes call every successful `reply` an
answer. `authority/activity-wire.ts` sends a closing note as `turn_end`, with
no subject or recipient, for member writes, replication and catch-up. Those
peers ignore it in digests and can relay its body and asker (`refId`) through
an ordinary activity snapshot. Updated receivers restore the local timeline
row before applying it. Deliberate messages and failure receipts are unchanged.

**Who receives what**

A member's internal sub-agents belong to its local caller scope, not the public
office roster. Federation does not publish their identities, execution profiles,
status or ancestry through control feeds, replication or snapshots. Existing local
records are retained without granting them a federation identity; ordinary member
admission never resolves a private participant as a standing member.

Ordinary messages use protocol 4's existing authenticated wake and durable control
feed. They require no recipient ticket or owner preflight round trip. Request
cancellation and recipient incarnations are local execution details, not wire
requirements that an older owner could silently ignore.

User-initiated remote stops keep the existing owner-served protocol 4 contract.
An internal tool requiring an exact assignment or controller check may stop a
local session through the local runtime, but must refuse that operation before
sending to a remote owner: protocol 4 cannot promise those conditions. This does
not disable ordinary team messages or the user's remote stop. Persisted entries
from experimental participant publication are not deleted or republished as
ordinary members; unsupported control entries retain the feed's existing
forward-compatible consume behavior.

A node's inbound traffic is meant to grow with what it owns, what it shows, and
a digest of the rest, never with the size of the office. Every
subscription-like state is soft state, re-declared after each (re)join,
reconnect or election.

- Live streams — `stream-subscriptions.ts`. A joiner subscribes, at the
  authority, the team sessions its local viewers render in detail (bootstrap
  bridges `services/conversation-detail` into `setWatchedSessions`). The host
  forwards a session's `stream-frames` in full only to its subscribers, never
  back to the producer. Every other node still gets the batch's status events
  (turn start, completion, error, a question or approval waiting; relay
  `statusOnly`, the same rule as `shared/agent-event-visibility` for local
  clients), so a "running" indicator never goes stale on a node that is not
  showing the session. The rule lives in one function, `fanOutStream`, behind
  a `StreamRoute` seam that the first host and an elected authority each supply
  (LAN clients and relayed members; dialed peers, election legs and a claimed
  room; nodes confirmed offline are left out). Every batch the serving node
  receives, from any source (a LAN or dialed-in session, the relay, an
  election leg), passes `acceptServedStream`: it is accepted only from the node
  that owns the streamed member, as proven by the transport (the session
  identity, the relay-stamped sender, the dialed peer) and never from a label
  the frame carries, and it is re-sent to everyone but that node. A relayed
  batch with no stamped sender is dropped. A backed-up LAN client receives
  stream batches reduced to their milestones (`relay.milestoneOnly`), so it
  still ends with the full reply. Replication, ctrl, roster and presence frames
  are never reduced.
- Roster — the coordinator versions its roster. When membership is unchanged
  it sends run state only (`member-status`, changed members). A re-projection
  with nothing changed is an empty status at the current version. A joiner
  whose version does not line up asks for the full roster (`roster-request`).
  A full roster goes out only on a structural change or a join; there is no
  periodic resend (the run-state liveness re-projection keeps sending statuses,
  which is what exposes a missed one). `onMembershipChanged` is separate from
  `onRosterChanged`: the latter also fires for run-state status updates, while
  the former fires only when a join actually added members — the signal the
  authority uses to report a cross-machine roster change to team telemetry.
- Wakes and turn completions — `ctrl-feed.ts`. A node addresses each peer on its
  own feed, `ctrl:<peer>`, which only that peer reads and which prunes on that
  peer's ack alone.
- Session transcripts — lazy replication (`session-feed` `wantsReplica`). A
  joiner copies only the sessions a local viewer shows; the rest are remembered
  from the authority's `feed-digest` frames and subscribed when shown. A copy
  nobody here shows any more is released (`feed-unsubscribe`) after
  `REPLICA_RELEASE_GRACE_MS`, keeping its cursor, so traffic follows the
  sessions shown now. **A
  joiner does NOT keep a copy of a session merely because it messaged or was
  addressed to one of its own members — only sessions a local viewer shows. Do
  not re-add that rule:** a member's session in a piece of work holds its
  exchanges with everyone, so copying it on that basis put the office's busiest
  transcript on every node (measured at host+30: 132 KB per joiner, growing
  with the office), while what was said to our member is already in our
  member's own transcript. History is guaranteed readable while the authority
  is online; a copy that is not local is fetched when shown. The serving node
  sends each peer one full digest when it comes online or its join-request is
  admitted (a quick restart is never seen as an absence), then per tick only the
  feeds that grew since it last told that peer (a full resend every 10 min
  heals a lost one), so an idle office announces nothing.

**Manager (the facade)**
- `manager.ts` — `createFederationManager(deps)`: per-node facade over all hosted
  + joined offices. Owns host/join lifecycle, inbound routing + origin assertions,
  wake dispatch, roster egress, and the transport re-form seam. See below.
- `remote-busy-overlay.ts` — a small self-contained collaborator the manager
  composes: tracks members whose turn is running on a **remote** owner (keyed by
  wake correlationId, TTL-backstopped) so the roster projected to viewers pulses
  joiner-owned members too. Every mutation asks the manager to schedule a
  throttled roster refresh.
- `relay.ts` — `createRelayCapture` (owned member's activity → relaySink) +
  `createStreamReplay` (received activity frames → local agent events, viewer
  renderer zero-change).
- `session-feed.ts` — session-transcript plane over the feed substrate (`log/`).
  Replication is lazy on joiners (see "Who receives what").
  A node that does not serve drops its copy of an unwanted feed a week after
  its epoch ended, rewinding the cursor so that opening the history later
  subscribes afresh.
  the OWNER appends each transcript message to its own `session:<sessionKey>`
  feed (single writer). A consumer writes one history-cache row per entry (the
  rows the manager's cache-first `fetchMemberHistory` reads, so history opens
  locally); only the node that SERVES (the office authority) also keeps the
  verbatim mirror row, because it alone serves feeds onward (joiner↔joiner
  replication over the star). Rows of a running turn are provisional: the
  transcript reader places what arrived during a turn after its reply, so a
  published row can move to another seq or change until the turn ends. The
  publisher withholds the trailing reply while the turn runs, and when it ends
  appends same-seq revisions for every row it published during the turn that
  changed; consumers upsert by message seq. A turn that ends with fewer rows than
  it published is not expressible this way, so the cache-first read reconciles
  with the owner from the cached last reply on (rewriting rows that differ,
  dropping rows the owner no longer has) after serving the local copy. A node elected later starts its mirror mid-feed
  and announces that floor (`truncatedBeforeSeq`), so a consumer behind it skips
  ahead; the hole this leaves in its history copy is detected by the cache-first
  read and filled from the owner. History is guaranteed readable while the
  authority is online — not when the authority's copy is gone — and a copy that
  is not local never reads as "this member said nothing": the read reports the
  owner unreachable instead. Retention: a node that does not serve drops the
  prefix of its own feeds the authority has acked (keeping the last entry, which
  the publisher reads back). Discovery, from an in-memory table of servable feeds
  (the tables are scanned once): an owner announces its own feeds to the
  authority with `feed-advertise` (on append and on the slow re-announce tick);
  the authority announces to peers with `feed-digest`. A consumer that wants a
  feed and is behind answers with `feed-subscribe` from its watermark. A received batch applies in one transaction. Publish
  triggers: the manager's `relaySink` (debounced + finalize pass) and a
  start-time heal.
- `replica-events.ts` — turns what one hot-standby apply pass changed into
  renderer events: each replicated board row is a `team:blackboard` delta the
  renderer merges; `team:updated` (a whole-office reload) is reserved for an
  epoch change, a snapshot, or a catch-up page too large to send row by row.
- `session-deps.ts` — location-aware session deps so a woken member runs with the
  right owner-resolved space. Owner resolution uses standing membership scoped to
  the team; private sub-agents stay local. Also where "stop this member" becomes
  position-transparent: a locally-owned member is aborted in place, a remote one
  over the stop plane. Unlike `closeTeamSession`, doing nothing for a remote
  member is not an option — someone asked for a running turn to end. A wake's
  hold on the session while it waits for a slot (`holdTurn`) is taken only for a
  member this machine runs; a remote one's owner holds its own when the wake lands.

**M2 authority — `authority/`**
- `office-authority.ts` — the per-office integration root composing the pieces
  below behind one `handle(from, frame)` dispatcher the manager routes `onM2Frame`
  to. Derives election/replication "views" from the office_nodes ledger; applies
  replicated roster ops to it (committed roster) and owns the roster-replication
  API the manager calls on admissions/departures.
- `term-state.ts` (tenure), `election.ts` + `handover.ts` (authority election &
  post-handover reconcile — a freshness-vetoed candidate (STALE_LOG/STALE_ROSTER)
  now catches up from the vetoing voter then re-claims, bounded by the attempt
  cap; the winner broadcasts `authority-announce` so losers realign + re-form
  transport immediately), `reconcile.ts` (owner reachability / orphan re-drive),
  `replication.ts` (blackboard write log + acks to hot-standbys; catch-up
  responses carry the responder's committedSeq, and a standby applies one only
  if it answers its outstanding request. Replayed entries keep the term they
  were committed in. From the believed authority a page is applied whole; from
  any other responder (a voter a vetoed candidate pulls from), entries past its
  committed seq are taken only from the current term onward, so a deposed
  authority's uncommitted older-term tail is not. A catch-up response never
  establishes a newer authority: its sender may only be a voter that knows the
  winner. A paused node resumes only after its currently believed authority
  answers an unexpired request at the same term and the reported tail and
  committed position have been applied. A newer authority must first be learned
  through the established authority-announcement or replication path. Lost
  catch-up replies retry only while the node is paused and that authority is
  online; stopping the office cancels the outstanding request. Recovery also
  follows a successful rejoin: the grant notifies the admitted sender's
  online lifecycle after transport admission, even if the handshake already
  restored its ledger row to online. No other roster peer is treated as reachable
  by that handshake. A standby pages itself to the head, one transaction + one
  ack + one applied notification per page; a
  snapshot carries tasks, findings, epochs, checks and the open epochs'
  activities). The log is retained whole today. Since the version gate
  guarantees every node reads the full snapshot, pruning is now safe to add
  when the log's size calls for it, with this floor: never past the slowest
  KNOWN standby's ack (a known standby that has not acked since the authority
  took office counts as 0), never inside the newest `REPLICATION_LOG_RETAIN`
  entries; a standby keeps committed − `REPLICATION_LOG_RETAIN`. Its size
  (rows/KB) rides the per-office health line every 10 minutes),
  `owner-tenure.ts` (the office's first host taking the office back from a
  tenure elected while it was away; see "The first host coming back" below),
  `scope-gate.ts` (invite-scope enforcement), `governance.ts`,
  `escalation-routing.ts`, `location-aware-blackboard.ts`,
  `artifact-fetch.ts` (lazy artifact bytes), `history-fetch.ts` (transcript pull),
  `stop-turn.ts` (owner-served turn abort: a stop pressed on a viewer's machine
  travels to the node actually running the member's turn — same pending table,
  host relay and ownership gate as the transcript pull, answering a fact rather
  than a payload).

`model-check` and `model-result` are optional, transient requests. A viewer asks
the office authority, which checks membership and routes to the member owner.
The owner verifies its own failure record and runs a fixed connectivity check.
Only identifiers and a boolean travel; no endpoint, credentials or prompt. An
unreachable or older peer gives no receipt, leaving the warning unchanged.

## Compatibility policy

Today: one protocol and an exact-version gate, no negotiation. Every node
speaks exactly `FEDERATION_PROTOCOL_VERSION`
(`src/shared/federation/protocol-version.ts`). The joiner sends it in its
`join-request`; the authority refuses any other version with a
`VERSION_INCOMPATIBLE` join-reject; a joiner refuses a
`join-grant` whose version differs from its own. Either refusal is terminal. A
join that carries no version at all is admitted: every socket-borne join sets
one, so only an in-process link omits it. `isSameProtocol` in `protocol-m2.ts`
is the single place where this gate decision is made. Keep the gate there, and
keep it small. A refused node is not in the office until a join of its is
admitted, on a LAN session and over the relay alike: the host drops its other
frames (heartbeats included, so it goes suspect → offline as usual; the health
line counts them as `refusedDropped`) and, once
`handleJoinOnHost` sees the refusal, forgets it on the ctrl feed both ways
(`CtrlFeed.forgetPeer`). No wake is pushed to a node that cannot answer it, and
nothing an earlier frame of its subscribed keeps being re-asked of it.

Both `join-reject` and `join-grant` always carry the sender's own `pv`
(`types.ts`), so whichever side is refused can tell which one is actually
behind instead of just "not equal" — `manager.ts`'s `resolveVersionMismatchDetail`
compares it to `FEDERATION_PROTOCOL_VERSION` and, when the far side is behind,
resolves its owner's display name from this node's last-synced roster
(`Team.hostNodeId` → the member whose `ownerNodeId` matches). The result rides
the `update-required` office status as `versionMismatch` (`shared/apps/team-types.ts`
`TeamVersionMismatch`) on both paths that can produce it — a startup re-join
(`office-recovery.ts`) and a live reconnect after a prior successful join
(`onOfficeAccessLost`) — so the renderer shows "you are behind, update" with a
working check-for-updates action only when THIS machine is the one behind, and
names the lagging teammate with no such action (checking for updates here
cannot fix a mismatch on someone else's machine) when they are. A reject
without `pv` is resolved the same way, as the far side being behind: only a
reject can arrive without it (a grant without `pv` is admitted), and it comes
from a build older than the field, on an older protocol. The `joinTeamOffice`
IPC/HTTP response already carries `detail` structurally (both routes pass the
controller's result through unchanged), but the one-time manual "join a team"
dialog (`TeamJoinDialog.tsx`) does not read it yet and still shows the plain
generic message on `VERSION_INCOMPATIBLE`.

**Additive changes under one version.** Some changes ride version 4 without a
bump because an older node tolerates them, only showing less: the `ended` end
reason (an older node files the task as not completed until its work item
arrives completed with it), the replicated `firstHumanTurnAt` on an epoch row
(an older node drops the field and lists that run only where a person wrote
into it), and the mutable history tail (an older viewer keeps rows a running
turn later revised until it reads that history afresh). Anything an older node
could misapply rather than merely under-show needs a bump.

**Refused joins.** A joiner whose join is refused, for any reason, is outside
the office until a grant (`JoinedOffice.refusal`). Its presence FSM judges
nobody meanwhile — an office that refuses us goes silent, and that silence must
not start an election. The log says it once (one `join refused` line; the
health line counts the rest) and the user hears it once: from the join's caller
when the join was still pending (startup recovery, the join dialog), otherwise
through `onOfficeAccessLost`. The refused session sends nothing further
(`WsFederationClient.markRefused`). The gateway ends a member's session as it
relays any join-reject (`gateway/internal/room/room.go`); under the 1–30 s
reconnect backoff, which every re-auth reset, each reconnect re-drove the join
and a refusal came back about once a second, all day. The next connect waits
`REFUSED_JOIN_RETRY_MS` instead, doubling per refusal up to 10 minutes: from 5
minutes for a version gap (only an update and restart closes it), from 30
seconds otherwise (a refused credential can clear on the far side, e.g. once an
elected authority holds the replicated roster). A credential refused at the
socket (`auth:failed`) still stops the client for good.

Three things ask sooner, because they say the answer may have changed. A LAN
host keeps a refused session open, so its restart — most likely onto the
matching version — drops it and the client reconnects at once. An authority
whose grant this node refused for its version keeps the session too, believing
us admitted. Such a session carries nothing, so the client pings it every 30 s; a
drop whose FIN never arrived (the host lost power, or ended the connection while
this machine slept) surfaces as a reset on the next ping or as a ping still
unanswered at the one after, and the close reconnects as usual. Someone reading
the office (`noteOfficeViewed`, from `TeamService.getTeamDetail`: the team page
and status questions) asks again if the latest try is over a minute old. The
refusing node seen on our protocol version — admitted to an office hosted here,
or granting us another office — makes its version-refused offices ask at once.
The gateway sends members nothing when a host returns, and a refused member has
no session there to hear it anyway. An early try only moves a parked reconnect
forward or re-sends the join on a held session, after its caller returns; a try
met by the same refusal emits no event, so a page that reloads on events cannot
turn it into a loop. A grant ends the period (`onOfficeAccessRestored` → office
status `resumed`, which retires the sticky "needs an update" notice), and the
session it arrived on carries frames again (`markAdmitted`; a second join in
flight can be granted on the session that refused the first). A new
version here means a restart, and a manual join builds a fresh client; either
tries immediately. On the host, a node's refusals are logged in full once and
then as one count per 10 minutes.

The exact gate (2026-10-03) replaced a negotiated range (current 3, minimum 3)
with 4, so builds from before it (2.1.16-dev.0-rc.35 and earlier) and builds
after it refuse each other; until the direction above existed, the newer
joiner refused by an older host was the one told to update.

Released clients must keep collaborating when people upgrade independently,
including long audit freezes. Ordinary fixes retain protocol 4 and its existing
wire semantics. An added optional field is not breaking: peers ignore fields
they do not know. A version bump cuts updated nodes off from older ones and
requires an explicit product/release decision, never just a local bug fix.
Saving a temporary collaboration creates an ordinary single-lead team; legacy
coordinator repair is local data normalization, not a new distributed mode.

Normalize new behavior to the existing ordinary-team contract first. A future
incompatible protocol needs a separate compatibility plan and explicit product
approval covering older clients and ongoing work. Do not turn a rare-path data
repair into a requirement for every participant to upgrade together.

The gateway is not a federation peer. It is a separately deployed server that
may lag the apps, so its wire version (v1 / v2-gw, `gateway-attach.ts`) is
still negotiated on auth. That negotiation is intended and is not a
compatibility leftover to remove.

## Manager internals (`manager.ts`)

Shared per-node state (all keyed by officeId): `hosted`, `joined`,
`turnCompleteWaiters`, the `remoteBusy` overlay, `dialedPeers`,
`officeAddressBooks`, `rosterRefreshTimers`. Function groups:

- **Lifecycle** — `hostOffice` / `joinOffice` build a `Federation` (link +
  coordinator + optional M2 authority + optional gateway attach); `teardownOffice`
  (keeps the re-join record) vs `leaveOffice` (forgets it). `joinOffice` starts
  with `teardownOffice` (a re-join replaces what this node runs for the office),
  so it is never called for an office this node hosts: `joinTeamOffice` refuses
  one (`OWN_TEAM`). Otherwise the hosting stops, and with M2 this node grants
  itself the join and its roster rewrites the team's `host_node_id` to its own
  id — a read-only copy of its own team, deleted by Leave.
- **Leaving, and taking members out (joiner)** — The re-join record's bring set
  is what this node keeps in the office: a join bringing more adds to it, and
  only an exit drops from it. Every exit of a member of this node that this node
  hears of — taken out here (`withdrawMembers`) or removed by the authority
  (`member-removed`) — passes `forgetInJoinRequest`. It adds the member to the
  JoinedOffice's in-memory `departed` set and drops it from both copies of the
  join-request this node sends again: the manager's (reconnect, re-enroll) and
  the coordinator's (`rememberJoinRequest`; its answer to a host's
  `rejoin-request` and to a heartbeat from a host it had confirmed offline). A
  host holding a still-valid invite admits whatever a join-request names. A
  member removed while this node was offline is not heard of, so its next join
  brings it back (pre-existing; nothing in the join tells the two apart).
  `withdrawMembers` sends the `member-leave` every build on this protocol
  version handles, with a subset: the authority removes only those and keeps a
  node that still has others. The local rows go when its roster says so. It
  answers a `WithdrawOutcome`. What stays is counted without `departed` (rows
  still shown for members already on their way out); when nothing would stay it
  sends nothing and answers `last-members`, and the caller leaves instead, so no
  node is left in an office with no member of its own. It sends nothing while
  this node's join is refused or while the authority is confirmed offline. A
  node that serves the office itself (elected after the first host was lost)
  applies the member-leave locally instead of sending it, for a withdraw and a
  whole leave alike, and projects it like any authority. `signalLeave` names
  every member the roster has as this node's, `departed` included: a removal may
  never have arrived. `departed` also rides into `materializeJoinedOffice`, so a
  roster that still lists a member that left neither gives back its kept duty
  nor uses it up (apps/team DESIGN). No frame or field was added. A host on an
  earlier build evicts a relayed joiner's gateway session on every member-leave,
  so there a withdraw drops the joiner's other members for the second or so its
  client takes to reconnect; this build evicts only a node that took all its
  members out.
- **Inbound routing + origin assertions** — `handleHostInbound`,
  `handleGatewayInbound`, `handleJoinedInbound`. Every inbound frame is checked:
  its inner `officeId` must match the session's credentialed office, and its
  self-reported `fromNode` must match the identity the session **proved** at the
  WS auth handshake (`getSessionIdentity`) — closing same-office node spoofing.
  `stream-frames`/`turn-complete` (no source node) are asserted by session
  ownership instead. Relayed (gateway) frames trust the gateway's session binding.
  A directly joined LAN socket retains the host identity from its first roster;
  changing the believed authority does not relabel that socket. Gateway member
  sockets instead retain the gateway's authenticated `from` stamp on every frame,
  including after host replacement. A deployed gateway that predates host-origin
  stamping forwards host frames without `from`; those are read as the earlier
  client read them — the frame's own sender claim, else the believed authority
  (a relayed request is attributed to the authority that relayed it) — so the
  client never requires a gateway upgrade first. Dialed peer connections use the identity the
  dialer supplied and reject conflicting payload claims. Roster and member-status
  projections are accepted only from the current authority; ordinary peers cannot
  rewrite the membership metadata used to authorize a wake. Before the initial
  upstream identity is known, control feeds are not acknowledged and replay after
  the roster arrives; the raw-transport fallback returns an undelivered receipt.
- **Wake dispatch** — `sendWakeToMember` + `runOrForwardWakeOnHost` (a joiner→
  joiner wake is relayed through the host to the real owner and refluxed back).
  Admission binds the inner office to the authenticated transport office, checks
  epoch ownership, and requires `buildTeamSessionKey(appId, officeId, epochId)`.
  A peer cannot select an owner's private chat or another office's policy. The
  first receiving authority verifies the sender member belongs to the sending
  node and may contact the target under its office scope; the target owner
  accepts a relay only from its current authority. Both roles check that the
  target is a member, and an owner executes only a member it owns.
  Metadata can arrive after the wake. A coordinator holds up to 128 such wakes,
  rechecks every 250 ms, and returns an undelivered receipt after 30 seconds or
  on teardown. Known policy or session mismatches fail immediately. This wait is
  an in-memory admission buffer; durable feed receipt means received, not executed.
  Completion deduplication is scoped to the authenticated sender. An authority
  forwarding to another owner allocates its own correlation id, then returns the
  original receipt to the original peer. Each outgoing receipt waiter binds its
  office and expected peer before dispatch, so another peer cannot resolve it.
  **The permission-aware gate is on the OWNER.** `runLocalTurn` marks where each
  arriving request came from (`withExternalOrigin`: a colleague's, or a guest's
  where the frame narrows to one; a turn-end notice with readable facts to the
  lead is the runtime's own — team DESIGN "Where a request came from"), reading
  the team's lead and the piece of work from this node's records, and resolves
  the member's local workspace, then calls app-chat's common mailbox. Equal-authority work joins a running turn;
  other work waits as a merged following turn. Sender-side roster state is never
  a lock or a permission source. A paused digital human is not refused: pausing
  stops only its own scheduled and event runs, the same rule as on its own machine.
  Asynchronous messages bypass the sender's turn reservation and concurrency
  semaphore, so every message reaches the owner immediately. They retain internal
  per-correlation completion observers over the durable control feed: successful
  delivery clears the observer and busy overlay; admission errors and failures
  reach the sender and become failure records, and a wake that never ran is
  reported to the lead from the sending side, as for a local member (team DESIGN
  "Output is not delivery"). Waits still open when this node stops its federation
  are settled with `REMOTE_WAIT_ABANDONED_REASON`; their outcome is unknown, so
  they are not reported to the lead. The sending AI need not wait for
  that receipt. Relaying through an authority preserves failures instead of
  converting them into an empty successful answer.
  A sender's two-hour receipt deadline and the authority's ten-minute relay wait
  say only that a reply has not arrived. The direct-wake caller can end its own
  wait earlier; none of these deadlines stops the owner's session. A relay sends
  a separate directed `turn-wait` only when the originating request opted in
  (`acceptsReceiptWait`); without that flag it sends only the real final receipt.
  Control entries and raw frames have the same authenticated source and office
  checks. Both sender and authority keep the original route for a late outcome,
  once, without settling or waking the caller again. Detached observations hold
  only IDs and the audit destination, at most 1024 per node for 24 hours after
  detachment; the existing health tick, work closure and office teardown release
  them. They are not persisted. An older authority can discard its downstream
  route: its specific relay deadline is read as a wait by an updated sender,
  but a final receipt that authority never forwards cannot be recovered there.
  Live delivery keeps protocol version 4. Coalescing keys and original transcript
  records are optional request fields: an owner on an earlier build ignores them
  and runs each message as its own turn, as it always did, and an earlier sender's
  wakes satisfy wake admission unchanged (same correlation id, exact team-session
  key). Teammates on mixed builds keep working together.
- **Roster egress** — `broadcastRosterFor` (immediate) / `scheduleRosterRefresh`
  (coalesced during a run) / `projectMemberRemoved` / `projectOfficeDissolved`,
  and the liveness re-projection. All follow `servedFederation` (public as
  `servesOffice`): an office this node hosts and still holds the authority of,
  or a joined office it was elected authority of (not refused). Office-state
  and admitted member writes are captured into the log by the same rule
  (`routeSharedWrite`, `routeAuthorityWrite`). An
  elected node projects from its own copy of the team through the joined
  coordinator, whose snapshot already maps `SELF_NODE_ID` to this node's id, and
  over the joined link's router (inbound peer sessions, legs, a claimed room).
  The frames are the first host's (`roster`, `member-status`, `member-removed`),
  so a peer on an earlier build reads them; its roster version line starts anew,
  so each joiner asks for the full roster once. A joiner acts on
  `member-removed` / `office-dissolved` only from its believed authority, as it
  already did for `roster` / `member-status`; one at a higher term is first
  observed like an `authority-announce` (best effort, so it may be the first
  this node hears of the new authority).
- **Transport re-form seam** — after a host loss the authority moves to a peer;
  `repointLink` swaps a link's outbound sender in place (a JOINED office swaps
  only the **upstream** leg inside its router, so the ctrl shim and per-peer
  return paths survive), `redialToAuthority` resolves a sender via the injected
  `PeerDialer` (dialing a peer's **advertised URL** from the address book) and
  repoints to it. This is why nodes advertise a URL at join/host time
  (`advertisedUrl`, migration v5 on office_nodes).
- **Failure-window legs** — when a joined office's believed authority is
  confirmed-offline, `openElectionLegs` dials every known survivor so the
  untouched election module's claims/votes ride reachable transports ("one
  election, two kinds of legs"). A leg is torn down as soon as a better path
  exists: the peer's own inbound session (learned into `JoinedOffice.peerClients`
  by `handleJoinedInbound`) or, for followers, the redial to the new authority.
  The elected survivor answers the star that re-forms around it through those
  inbound sessions; a relay-backed office instead claims its gateway room with
  a term-locked `gw:host-attach` (see Gateway relay below).

> Refactor commitment: `manager.ts` has outgrown its facade role (the joined-
> office transport router — upstream/peer-session/dial-leg/relay resolution —
> now lives inline in `joinOffice`). The router is a self-contained concern and
> is to be extracted into its own module under `runtime/federation/` in the
> next structural pass; new routing behaviour should keep its seams (ctrl shim
> first, per-target resolution, single route per peer) so the extraction stays
> mechanical.

## Node address book

- **Hosted** office: peer addresses are the persisted `office_nodes.advertised_url`
  rows (this node's own ledger).
- **Joined** office: PEER contact cards from the authority's roster projection
  are **persisted** into office_nodes too (address book + the authoritative
  joined_at candidate order survive a restart), but they are presence-UNTRACKED:
  the coordinator's `isPresenceTracked` seam separates "I know your address"
  from "I measure your silence", so only the direct upstream (the believed
  authority, which moves after an election) is silence-swept. Untracked rows
  adopt the authority's presence-update projection into the ledger instead.
  A joined office whose node WINS an election flips to full host semantics —
  every ledger row is tracked (the winner is now the office's only presence
  source), with one fresh grace window granted at the win so survivors get the
  full re-enroll budget before any silence can confirm them offline.
- **Committed roster** — node admissions/departures additionally ride the
  replicated blackboard log (`roster_join`/`roster_leave` via
  `replicateNodeAdmitted`/`replicateNodeLeft`), so the election's quorum
  denominator every node derives from its ledger is the committed set, not a
  local view; `rosterEpoch` aligns across replicas from the same entries.

## Gateway relay (optional, off by default)

When `getGatewayUrl()` returns a URL, `hostOffice` additionally opens a
`GatewayAttachClient`. A node's return path is either `nodeToClient` (direct LAN
WS) or `nodeToGateway` (via relay), kept **mutually exclusive** per node —
whichever path a node's frames last arrived on is its return path. Absent gateway
config → pure-LAN behaviour, unchanged.

Edge assertion + host exemption: a **member** frame carrying `fromNode` must
match its proven session identity (anti-spoof, §9.1). The **host** — the room's
single pinned relay hub — is exempt, because it legitimately forwards frames on
behalf of members whose payload preserves the ORIGINAL requester's `fromNode`
(history/artifact fetch keeps it for the scope seam), which is never the host's
own id. Without the exemption those relayed frames are dropped and cross-member
history/artifact reads hang while everything else looks connected.

v2-gw resilience (wire version negotiated on auth, explicit reject on
incompatibility): `gw:host-attach` carries the authority **term** — the gateway
compares it monotonically only, admitting a higher tenure immediately (election
takeover) and refusing a stale one (`STALE_TERM`), with the retention-window
rule kept for term-less v1 attaches. While a room has NO host, the gateway
relays the ELECTION control vocabulary member↔member (rate-limited, admitted
members only), so a relayed office can elect through it; the winner claims the
room via `ensureJoinedGatewayTakeover` (a joined office learns it is
relay-backed from `gw:host-lost`). The gateway still holds no roster and never
interprets payloads beyond `kind`.

A connected host is never displaced at the gateway: a higher term takes over
only a room whose host is gone, and a refused attach leaves the pin unchanged.
The refusal (`HOST_CONFLICT`, `STALE_TERM`) carries the pinned `term`. A
gateway that predates that field refuses every termed attach to a room pinned
higher, so after a `STALE_TERM` without a term the next attach is term-less,
which such a gateway admits once the holder has been gone past retention.

### The first host coming back

The node that created an office (it hosts it; `hostOffice`) never follows
another tenure. While it is away its members may elect one of themselves,
which keeps the office working (for a relayed office, it also claims the
room). When the first host returns it takes the office back with no step by
anyone, on a relayed and a LAN-only office alike, and members on any build
follow it, because it uses only what every shipped build does:
answer a `catchup-request` from its own log, and follow an announced higher
term (an elected member doing so closes its room claim and re-enrolls).

- **Reaching the holder.** A refused claim is kept open
  (`GatewayAttachClient.onAttachRefused`). The gateway leaves that session in
  the room as a pending member, routes its frames to the room's host, and
  delivers the host's addressed answers back. Frames queued for the room
  before the refusal are dropped: they describe a state its holder never had.
- **Taking it back** (`owner-tenure.ts`). The first host probes the holder
  with a `catchup-request` (see "Every admitted node" for where a probe
  starts), merges the answer, takes a
  term above both the holder's and the pinned one, and announces it through
  the refused session. The holder follows and leaves the room; `gw:host-lost`
  reaches the refused session and it attaches at once with the new term. On
  attach the term is announced to every member, and a term raised while
  attached is re-sent to the gateway so the pin follows it.
- **A holder that is gone** answers nothing (a hostless room relays only
  admitted members' election frames). When the refusal reported the pinned
  term, the first host claims the room above it after `ROOM_HOLDER_ANSWER_MS`
  without raising its office term, which rises only once a member of that
  tenure is merged. Behind a gateway that reports no term it waits out the
  retention window and attaches term-less.
- **Members are asked to rejoin on the first claim of the room after the first
  host starts, and on the first claim after a refusal** (another node held the
  room). A member that reconnected while this host did not hold the room sent
  its join into nothing and stays unadmitted, hearing no broadcast, until the
  gateway times its session out a minute later; a `rejoin-request` addressed to
  it reaches it there. A claim after an ordinary reconnect (sleep, a network
  change) asks nothing: the gateway kept every member admitted while the room
  was held for this host, and each rejoin costs a presence broadcast and a
  roster, so asking every member would cost the square of the office's size.
- **Every admitted node is probed too**, because the holder may be gone when
  the first host returns, and because a node's term says nothing about its log: a
  member may already follow the first host and still hold records an earlier
  successor wrote. A probe compares logs, never terms. Two logs holding the
  same entry at a seq agree below it, so a probe compares one entry: the last
  one the node acknowledged from this log, or this node's committed one when it
  has heard no acknowledgement since it started, and reads only what the node
  holds above it. A member that reconnects after missing ten records returns
  one or two entries, not its whole history. A node whose log ends before that
  point is compared at the last entry it reports committed; only when the
  entries differ does the probe step back, one term of this log at a time,
  until the logs meet. A node's catch-up request waits while its probe is out
  (`deferCatchup`), so it is answered after the comparison.
- **The term is repeated until every node has joined again.** On the local
  network a member that followed the elected node hears the first host only on
  the session it first joined over, which reconnects on its own backoff
  schedule and carries nothing addressed to it. After taking the office back
  the first host repeats its announce every `REANNOUNCE_INTERVAL_MS` until each
  node in its ledger has joined it again, for at most `REANNOUNCE_WINDOW_MS`.
  Nothing is repeated in an office that was never taken over.
- **Merging** (`replication.ts`). From a node holding a higher term, the log
  above the meeting point is adopted at its own seqs and the first host's own
  entries there are appended again above it, applied again in that order, so
  every node ends with the same rows (the other tenure's writes, then the
  first host's). From any other node, entries this log lacks are appended in
  the current term with their fids. A node whose log differs at some seq, or
  that wrote a log as an authority it never counted as applied (an elected
  member that was deposed while running skips its own entries by fid without
  moving its position, and would ask for the same page forever), is answered
  with a snapshot that also carries every finding epoch and record row written
  above its position. A node that had acknowledged the first host's old
  numbering gets one too. A node that can only answer with a snapshot (its log
  no longer reaches the comparison point) has its rows added and never
  overwrites a row the first host holds, with one exception: when that node
  holds the tenure being taken back, a task both sides hold keeps the later
  change by `updatedAt`, since that tenure ran the office meanwhile and every
  node is then brought to the merged board. Anywhere else a writer's clock
  running ahead could replace the office's row with a stale one.
- **Replicated writes of the other tenure** that reach the first host are
  dropped; the first is logged per sender and tenure, the rest are counted on
  the office health line (`foreignDropped`).
- **Not covered.** A member profile edit written while the office was split
  reaches a node that needed a snapshot only with the next edit, since
  snapshots carry no profiles.

## Where to make a change

| Task | Start here |
|---|---|
| Join/presence semantics, roster snapshot shape | `coordinator.ts` |
| A new office-shared row (not on the board) | `protocol-m2.ts` `ReplicationOp`, then `manager.routeOfficeStateWrite` + the injected `applyOfficeState` |
| A new M2 control frame / reject reason | `protocol-m2.ts`, then the `authority/*` handler; a breaking change also bumps `FEDERATION_PROTOCOL_VERSION` |
| Host/join lifecycle, inbound routing, wake, egress | `manager.ts` |
| Election / replication / reconcile / scope | `authority/*` (via `office-authority.ts`) |
| Transport wiring / injected deps | `bootstrap/extended.ts` (`FederationManagerDeps`) |
| Gateway relay behaviour | `gateway-attach.ts` (+ the gateway Go module, out of this tree) |

## Known gaps

### After the elected authority itself leaves

It removes its own members and replicates its departure before it goes, so the
others drop its members and ledger row. In the in-process simulation the
remaining nodes then do not elect a new authority (also true before roster
egress followed the elected node); not yet investigated on real processes.

## Tests

Traffic bounds (who receives what, per plane and frame kind, and that a joiner's
traffic does not grow with the office) are asserted during development by
`tests/unit/apps/runtime/federation/_sim/traffic-bounds.sim.test.ts`: an office of
real managers (10 to 100 nodes) over an in-process accounting bus on fake timers,
in seconds. The real-process `npm run test:team -- scale` suite is the
release-time confirmation of the same bounds.

Unit tests live in `tests/unit/apps/runtime/federation/*` (in-memory hub +
in-process links; `_fake-gateway.ts` is an in-process stand-in, while
`gateway-interop.test.ts` and `owner-return-interop.test.ts` run real managers
against the real Go binary through `_go-gateway.ts`). The first host's return
is unit-tested in `authority/owner-tenure.test.ts`, and on real processes over
the local network by the cluster scenario C6b. That it works with members on
shipped builds was checked against those builds and is not a standing test.
Federation/team changes additionally require the multi-process cluster
tier in `tests/decentralized/` (`npm run test:team -- federation`) — build first,
never run suites in parallel.

### Conversation-led collaboration boundary

A team coordinated by a space conversation can be shared as before. Content from
another machine never joins the owner's running space turn: the coordinator
delivers it with the `external` identity, so it runs as its own turn afterwards
(see team DESIGN "External work and a space coordinator").
