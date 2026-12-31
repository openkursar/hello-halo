# Analytics Module — Design

## Purpose

Single entry point for all telemetry in the main process. Accepts events from
the renderer (via IPC or HTTP), from internal subscribers (app lifecycle, run
lifecycle), and from startup snapshot, and fans them out to a pluggable set
of providers (GA, Baidu, self-hosted Telemetry).

Disabled in development (`is.dev`) and in open-source builds where no
provider credentials are injected.

## Directory Layout

```
src/main/services/analytics/
├── analytics.service.ts     # Singleton service: init, track, destroy, watermark,
│                            # trackErrorSurface
├── types.ts                 # AnalyticsEvent*, UserContext, AnalyticsConfig, AnalyticsProvider
├── error-code.ts            # Shared deriveErrorCode helper (privacy-safe first token)
├── event-id.ts              # Stable run, replay and team event IDs
├── team-events.ts           # Team usage event contract
├── product-projection.ts    # Fields ordinary product channels may receive
├── index.ts                 # Public re-exports
├── snapshot.ts              # Startup snapshot + run replay (one-shot per launch)
├── providers/
│   ├── base.ts              # BaseProvider: timeout / retry / safeTrack / logging
│   ├── ga.ts                # Google Analytics 4 (Measurement Protocol)
│   ├── baidu.ts             # Baidu Tongji
│   ├── telemetry-fields.ts  # Shared blocked and build-sensitive fields
│   ├── usage-batch.ts       # Named scalar event schemas and encoded byte budget
│   └── telemetry.ts         # Self-hosted provider and shared HTTP sender
└── subscribers/
    └── apps.subscriber.ts   # AppManager + Runtime lifecycle → analytics events
```

## Core Concepts

### Singleton service (`analytics.service.ts`)

- `analytics.init()` — called exactly once from `main/index.ts` after
  `app.whenReady()`. Loads config, builds `UserContext`, initializes every
  provider that has credentials.
- `analytics.track(name, properties?)` — the product event entry point. It
  targets channels whose `purposes` include `product`; each channel's
  `project()` produces the payload that channel may receive. Dropped silently
  (with a throttled warning) when init has not completed.
- `analytics.trackDiagnostic(name, properties?)` — the diagnostic entry
  (performance only). It targets channels whose `purposes` include `diagnostic`,
  so product channels never see process/memory events and no event-name prefix
  routing exists. The product `track()` refuses a stray `perf.*` name rather
  than letting it reach product channels.
- `analytics.usageChannel()` — the active writer grant, cancellation signal
  and sender, or null. Only the grant crosses the writer boundary.
- `analytics.destroy()` — called from `cleanupExtendedServices`. Triggers
  provider teardown (Telemetry flushes its batching queue).
- `analytics.whenSettled(timeoutMs)` — returns a promise that resolves once
  `init()` has finished (success or skip). Used by consumers that start on
  the same tick as init (notably `snapshot.ts`) to avoid race-drop.
- `analytics.getSnapshotState() / setSnapshotState()` — persists the
  `(lastSnapshotRunId, lastSnapshotTs)` watermark pair to
  `config.analytics.*` for the run-replay module.

### UserContext + external ID

On desktop, `UserContext` carries an anonymous per-install UUID (`userId`). When
`product.json.identitySource` is configured, `track()` resolves an
externally-meaningful UID from the active AI source via a dot-path
(e.g. `user.uid`) and sets `UserContext.externalUserId`. Resolution is
cached by `(sourceId, path)` so switching the active source or editing the
product config invalidates the cache on the next `track()`.

### UserContext in server mode

In server mode (`HALO_SERVER_MODE`) the outbound event context uses
`foundation/runtime-mode.ts#getInstanceId()`, the container hostname, instead of the stored install UUID. A
container filesystem is not a dependable anchor: when it resets, the
"persisted" UUID is regenerated and every cold start is ingested as a new
install. A random UUID also cannot be traced back to a deployment, while the
hostname on serverless/Knative-style platforms is the service or function name
operators already know. Only the identity comes from the platform; the
`lastSnapshot*` watermarks are still read from disk (they track how far
automation_runs forwarding got), and the instance id is never written back.

Two consequences: scaling out gives one `userId` per replica, and in server mode
`userId` identifies a deployment, not a person — one process serves every
remote client.

`UserContext.runtimeMode` is `'server'` there and absent on the desktop, so
desktop events are unchanged. It is the only signal separating a server
deployment from a Linux desktop (`platform` is `linux` for both).

The desktop never reads the hostname for this identity: `getInstanceId()` returns `undefined` there.

### UserContext + host identity (enterprise-internal only)

When `product.json.telemetry.collectHostIdentity` is `true`, `track()` also
calls `refreshHostIdentity()`, which reads OS username, Windows domain
(`process.env.USERDOMAIN`), hostname, and every non-internal network
interface via `foundation/host-identity.ts#getHostIdentity()`, and sets
`UserContext.hostIdentity`. Result is cached for 60s
(`AnalyticsService.HOST_IDENTITY_TTL_MS`) — long enough to avoid re-walking
network interfaces on every event, short enough that a long-running session
doesn't keep reporting a stale IP (which would misattribute another
employee's activity when matched against DHCP logs by event time).

Purpose: correlate the anonymous `userId` with a real employee. Feasible only
in a real-name-registered, enterprise-managed network (a corporate VDI fleet,
where IP/MAC already map to an employee in security's NAC/DHCP records) —
never enable this flag for a public/open-source build.

`collectInterfaces()` deliberately does **not** filter virtual adapters the
way `getLocalIp()` (used for remote-access pairing) does: on a VDI the
adapter that carries real traffic is frequently a hypervisor-presented NIC
(VMware/Hyper-V) that a virtual-adapter name filter would exclude. All
candidates are reported; matching against corporate network records is a
server-side job.

Any single collection failure (no passwd entry, hostname lookup failure,
`networkInterfaces()` throwing) degrades that field to `undefined`/`[]`
rather than raising — see `host-identity.test.ts`. `refreshHostIdentity()`
itself is additionally wrapped in try/catch, mirroring
`refreshExternalUserId()`.

**Ordinary events only.** `context` is sent as a single
JSON object (`telemetry.ts` payload), not run through
`sanitizeProperties()` — that pass only inspects `event.properties`. This is
why the gating flag lives directly in `product.json.telemetry` rather than
`allowedSensitiveFields`: there is no filter to opt fields into, the whole
block ships whenever the flag is on.

### Providers

All providers implement `AnalyticsProvider { name, initialized, init,
track, destroy? }`. Providers are isolated via `Promise.allSettled` — a
failure in one cannot starve the others.

| Provider  | Transport       | Batching | Flush                      | Privacy filter |
|-----------|-----------------|----------|----------------------------|----------------|
| Baidu     | Image beacon    | none     | immediate                  | upstream only  |
| GA4       | Measurement API | none     | immediate                  | upstream only  |
| Telemetry (ordinary) | POST /v1/events | memory | 5 s quiet, 100 events or shutdown | event keys + shared policy |
| Telemetry (usage) | POST /v1/events | ledger references | staggered, single flight | versioned schemas + shared policy |

`telemetry-fields.ts` blocks content, paths and credentials, even if a build
opts in. Sensitive names, token counts, error codes and scoped identifiers
require `product.json.telemetry.allowedSensitiveFields`. Snapshot arrays are
checked separately. Ordinary events use `EVENT_WHITELIST` for known names;
unknown names still pass the shared policy. Usage rejects unknown events and
fields. Missing endpoint or API key disables the provider.

Collection points never apply build policy themselves. The telemetry provider
applies the product's sensitive-field allowlist to both delivery strategies,
including optional `conversationName` and `taskName`. No name is inferred from
message text, a task description or an identifier. The host must attest formal
team names before the provider considers name permissions. No such attestation
can be submitted as JSON. `reporting-names.ts` is the dependency-free public
host contract for the transport, stores and event producers. Owner edits and
catalog installations are identified by host symbols, never request fields.
Stores retain provenance alongside the name, not an upload grant, and bind it
to the exact local identity and value on read. App lifecycle, replay, startup
inventory and message events carry a spec ID only for verified catalog installs
or explicit owner renames. Message conversation IDs must be UUIDs, never IM
session keys. Recipient names require app provenance. A team-scoped recipient
or roster member also requires a verified team; a member must separately have
an explicit name. The provider checks field permissions independently. Product
providers do not receive sensitive keys or nested app data. The internal
sender excludes request and response bodies from developer HTTP diagnostics.

### Team usage reports (`team.*`, `digital_human.communication.*`)

Team activity is product behavior, so these are product events: `analytics.track`
from the collection point, no feature flag, no field-completeness gate and no
old-team backfill. A product channel's `project()` decides which fields it may
see; run and roster events reach product channels, while per-message
communication is collected for the authorised collector only (see below).
Usage batches, including team task and team run outcomes, never enter GA/Baidu.

- GA/Baidu receive the run and roster projection defined in
  `product-projection.ts`: run trigger/status/duration, roster status/change/time
  plus member counts. `teamId`, `teamName`, `memberName`, `appId`, `runId`,
  `messageId`, `eventId` and the roster member array are removed.
- Per-message communication is not projected to product channels. Those channels
  already receive `message.sent` / `message.received` for the same human-facing
  chats; forwarding every communication event would add one GA request and one
  Baidu IPC hop per message without adding a new product dimension.
- Telemetry receives the full event, subject to its existing `EVENT_WHITELIST`
  and `allowedSensitiveFields`. It can join runs/messages by team and member.
- A paged roster contributes only its first page to product channels, so page
  count never becomes team count. Baidu's `_trackEvent` bridge carries only
  category/action/label/value, so it provides an event-level count and not the
  projected dimensions; GA carries the projection in its params.

`eventId` is a deterministic hash of the logical event (team, authority term,
roster revision/page, run id, message id), so a duplicated delivery reuses the
same id and the collector can store it idempotently. Every event carries
`schemaVersion: 1`.

| Event | Emitted when | Key fields |
|---|---|---|
| `team.roster.snapshot` | The authority changes a formal team's name/roster/lead or dissolves it. Paged at 50 members; an empty roster is one page. Every page is a complete snapshot of its revision, so a member present in an earlier revision and absent from a later one is a departure — the collector keeps their activity history without a second "left" event. | `teamId`, `teamName`, `teamCreatedAt` (original), `teamStatus`, `changeReason`, `authorityTerm`, `rosterRevision`, `pageIndex`, `pageCount`, `memberCount`, `leadCount`, `systemCoordinatorCount`, `members[]` |
| `team.member.run.started` / `.finished` | A team-session turn actually starts / ends. One per engine turn, however many model/tool rounds it makes. | `teamId`, `teamName`, `appId`, `runId`, `activityId`, `epochId`, `teamTaskId?`, `triggerType` / `status`, `durationMs` |
| `digital_human.communication.message` | A human message is accepted by the receiver, a digital human's reply/question is written or accepted by the platform, or a directed teammate message is accepted by its target. | `messageId`, `scope`, `teamId?`, `teamName?`, `sender*`, `recipient*`, `channel`, `imProvider?`, `messageKind` |

Collection points follow the delivery boundary, not the click:

- **Roster** — `apps/team/roster-reporting.ts`. Only a locally hosted, formal
  team (not a joined replica, not an ephemeral collaboration) reports. The
  persisted `teams.roster_revision` advances with each reported change. There is
  no old-team baseline: an existing team enters the report on its first roster
  change. A dissolve is emitted only after the rows are actually deleted.
- **Runs** — `apps/runtime/app-chat.ts` allocates the member run ID before
  observation, emits a start only after the engine accepts the message and a
  finish in the turn's `finally`. Its `activityId` is the same ID and uses the
  same `runId` permission. A team timeout maps to
  `timed_out`; a deliberate stop to `stopped`; an escalation to
  `waiting_for_human`. The executor's machine emits, never the relay.
- **Human → digital human** — `apps/runtime/app-chat-delivery.ts` for desktop,
  remote web/mobile and direct HTTP (client channel travels on `AppChatRequest`);
  `apps/runtime/dispatch-inbound.ts` counts each original IM message before a
  busy-window merge, and the live-turn injection counts a real-time addition.
  IM `/stop`, `/clear`, reminders, automation input and space chat do not go
  through these paths.
- **Digital human → human** — an IM reply is counted after the platform accepts
  it; a native/remote reply after the turn's sink wrote it. A team
  `report_to_user` escalation is a `decision`, and a standalone run's final
  report is a `reply`; an IM escalation is counted once, as the reply the
  platform receives (the report tool is told to suppress its own count).
- **Digital human → digital human** — the *target* machine counts it when its
  mailbox accepts the envelope (`app-chat-delivery`, or the mid-turn injection
  in `apps/runtime/team/index.ts`). The bus envelope id and sender travel on the
  record's provenance metadata (`teamMessageId`, `teamFromAppId`). Runtime wakes,
  periodic checks and turn-end notices are not teammate messages; a decision
  answer is marked `teamHumanAnswer` and skipped. The sender side emits nothing,
  so a relay or a redelivery cannot double count.

Privacy: `teamId`, `teamName`, `memberName`, `messageId`, `senderAppId`,
`recipientAppId` and `recipientAppName` are global sensitive keys; `appId` and
`runId` are event-scoped so existing events keep their meaning. The roster array
is validated per item by `sanitizeRosterMembers` — unknown fields never ship.
No message body, natural-person identity, chat/group id, task title, duty, path
or credential enters these events.

Performance: the hot path allocates one event object and calls the existing
fire-and-forget batched provider (no network wait, no per-message request).
`tests/unit/services/analytics/team-overhead.bench.test.ts` keeps a generous
ceiling on a 10,000-message / 5,000-member check.

### Performance events (`perf.*`)

`perf.heartbeat`, `perf.process_crash`, `perf.crash_snapshot`, `perf.memory_pressure` are emitted by
`services/perf/perf-reporting.ts` from the health resource samples (never measured separately). They use the
**diagnostic entry** (`analytics.trackDiagnostic`), which only targets channels whose `purposes` include
`diagnostic` — currently the self-hosted Telemetry provider. Product `track()` never sees them, so no prefix
matching is involved. Properties are numbers, booleans and fixed enums, each key listed in `EVENT_WHITELIST`; the
authoritative schema for the backend is `local_docs/perf-impl/perf-telemetry-schema.md`. Crash evidence is
persisted before it can be lost (`session.lock` exit reason, `halo-pre-crash-<ts>.json` next to the minidumps) and
reported once on the next launch.

### Acknowledged usage batches

`analytics/usage.ts` is the Node-only public contract for the writer. It has no
network or desktop dependencies. `usage/telemetry-ledger.ts` maps committed
facts to named events and encodes one bounded page there. Main holds the active
grant and sends that page through the existing provider; credentials, the
current login and host details never go to the writer. Only the installation or
server instance (`context.userId`), runtime mode and app/platform metadata
identify the sender. It does not identify a natural person.

`telemetry.usageDelivery` absent keeps the existing event vocabulary and legacy
best-effort semantics, without profiles, new linkage or ambiguous retransmission.
Of the request fields, legacy tool calls retain only `requestId`; skill loads and
file changes carry none. `false` disables the channel. Reliable delivery requires an explicit version 2
contract for the effective endpoint, `idempotent: true`, `ack: atomic | items`,
and both `usageEvents` and `instanceId` in `allowedSensitiveFields`. An invalid
contract disables delivery, including a server override pointing elsewhere.
V2 identifiers and token fields require individual grants. Activity, parent and root
references that identify runs also require the run grant. Ancestor UUIDs with
unknown provenance use the stricter policy; ordinary chat ancestors with known
provenance need only their own field grant. `inputCategories`
permits estimates, not source identity; `inputSources` additionally permits
opaque source references and their contributions. Neither enables local capture.
Without a permitted request key no input profile is sent. A team name may reach
ordinary telemetry only with formal provenance and field permission. No usage
batch contains team names, credentials, file paths or user content.

Facts capture the active target, generation and field-policy digest on admission.
No stamp means local only, including migrated history. A provider activation is
one grant lifetime. Teardown cancels in-flight work; a new activation, even for
the same target, cannot revive it. Writer restarts keep the host's activation.
Ready references, not another payload copy, get ordered delivery positions. A
routed SDK mirror never becomes an independent bill. Its input profile belongs
to one attempt, not each resend. Only same-grant evidence may enrich dispatches.
A late change after transmission requires `revisions: true` and reuses the event
key with a higher revision; otherwise it counts as a local delivery gap.

V2 requests add `version: 2` and a fresh `batchId`. After durable storage the
receiver echoes both, with `accepted: true` for atomic batches or `accepted`
listing `{eventId, revision}` for individually persisted items. It keeps the
highest revision per `(context.userId, eventId)`. An HTTP status alone is never
a V2 receipt. Only a contiguous verified or intentionally skipped prefix can
advance. While work is pending, the sender checks every minute, regardless of
active AI work, and yields between at most ten pages (200 events / 256 KiB each).
It refuses redirects, expires observations after seven days, backs off with jitter
and Retry-After on transient failures and pauses on rejection. No database lock
spans the network.

Startup does not scan for pending records. An empty, read-only or storage-blocked
ledger puts the sender to sleep. New work or a status read after recovery can
wake it under the current grant. A status read checks the oldest 200 pending
references against that grant and the age limit without issuing tickets or
changing acknowledgements. The remainder is `unverified`, not confirmed pending.
Without an active grant all outstanding references count as restricted.

| Event | Observation |
|---|---|
| `activity.started`, `activity.ended` | Work without an existing automation or team member run lifecycle |
| `activity.segment.ended`, `activity.interval` | Execution segment end or measured queue, setup, wait or retry interval |
| `llm.invocation`, `llm.fallback`, `context.compaction` | Accounted request, model switch or context compression |
| `usage.input_profile` | Independent input estimate for one attempt or dispatch; never added to token totals |
| `tool.call`, `skill.load`, `file.change` | Tool outcome, skill load outcome or changed line counts without paths |
| `mcp.connect` | Runtime status change only on this path |
| `trigger.decision`, `app.state.changed` | Trigger disposition or app state transition |
| `decision.opened`, `decision.closed` | Human decision lifecycle, no question text |
| `team.task.status`, `team.run.ended` | Team task transition or team-wide outcome, distinct from member work |
| `message.delivery` | Delivery state transition by `deliveryId`, not another message count |
| `usage.recording_gap` | Missing observation evidence, not inferred consumption |

### Subscribers

`installAppsSubscribers(appManager, runtime)` wires the two domain services
to the analytics pipeline:

| Source event                 | Emitted analytics event |
|------------------------------|-------------------------|
| `AppManager.onAppInstalled`  | `app.installed`         |
| `AppManager.onAppUninstalled`| `app.uninstalled`       |
| `Runtime.onRunStarted`       | `app.run.started`       |
| `Runtime.onRunFinished` (ok) | `app.run.completed`     |
| `Runtime.onRunFinished` (err)| `app.run.failed`        |

Use the recorded status, not the scheduler's outcome. Waiting for an answer
is not a completion; a successful report without final text still counts as
`ok`. A skipped trigger did not execute; a replay with `status: skipped` is
not a successful run. A deliberate stop takes precedence and emits
`app.run.cancelled` without changing run history. Run events use `appId`, `runId`,
`activityId` (`run:<runId>`), timestamps and a stable `eventId`. `specId` and
fixed failure codes require explicit build permission. Neither those fields nor
new linkage fields are forwarded to GA/Baidu. Count tokens on model calls only.
The runtime isolates subscriber failures and never awaits telemetry.

### Model + tool observability

`llm.invocation` follows the local accounting projection: each observed
upstream dispatch owns its usage. A direct SDK attempt or a direct native
stream owns its own usage; a routed mirror never substitutes for a missing
send. Header-correlated dispatches wait up to two minutes for same-grant SDK
evidence, then report only the observed send. Group by `requestId` and `attempt` for
logical calls; `dispatch` distinguishes physical sends. Only the last dispatch
inherits SDK response metadata. A failed turn without a request does not create
a model call. Token quality distinguishes reported, estimated, zero-filled and
absent values. Reasoning is not added to output a second time.

`source` distinguishes `agent`, `app-chat`, `app-run`, `connection_test` and
`consolidation`. `channel` is the normalized entry channel, not an IM recipient
or platform parsed from a session key. `status` is `ok`, `error`, `cancelled`
or `unknown`.

`tool.call` replaces the per-turn tool summary. Filter out `excludedFromTotal`
wrappers when counting tools. Count skills from `skill.load`, not a generic
`Skill` invocation. An opaque `toolCallId` links related observations.

### MCP connection status (`mcp.connect`)

`scene` separates a single server validation (`probe`, `connectMs`), manual
batch validation (`test`, shared `probeDurationMs`), removal (`removal`) and
session status (`runtime`). Only the last comes from the ledger. GA/Baidu
receive only the manual test's status and tool count.

`mcp-manager.ts#testMcpConnections()` is called from both `ipc/agent.ts`
and `/api/agent/test-mcp`, and guards against concurrent runs with an
in-progress flag that, when tripped, returns the previous result's cached
`servers` array unchanged. Emitting one `mcp.connect` per server at the
call site (rather than inside the shared function) would re-report that
stale cache as a fresh verdict on every concurrent call — a user
double-clicking "Test connections" would double-count every server's
adoption. The event is emitted once, inside `testMcpConnections()` itself,
after the in-progress guard — a caller that only hits the guard produces
no telemetry.

### Error surface

`analytics.trackErrorSurface(area, error)` is the centralized way for
IPC handlers and service catch paths to record a coarse error map.
It is internally try/caught (telemetry must never re-throw into an
error path) and emits `error.surface` with two fields:

| Field        | Source                                       |
|--------------|----------------------------------------------|
| `area`       | Stable short string (e.g. `'agent-send'`, `'app-install'`, `'mcp-connect'`) |
| `errorCode`  | `deriveErrorCode(error)` — gated by the build allowlist |

Use `area` as a stable bucket for dashboards. `errorCode` is sensitive
and dropped for open-source builds.

### Startup snapshot (`snapshot.ts`)

Runs once per launch after both AppManager and Runtime are initialized
**and** after `analytics.whenSettled()` resolves. Emits:

1. `installed_apps.snapshot` — the current population of non-uninstalled
   automation apps (summaries only: appId, specId, type, version, status,
   installedAt). `specId` rides inside the `apps[]` array, out of reach of
   the key-level pass, so the provider strips it per element unless allowed.
2. `app.run.replay` — best-effort catch-up for terminal rows after the
   `(finishedAt, runId)` watermark. Look at the latest 200 runs per app and
   enqueue up to 2,000 in total. The watermark tracks enqueue, not HTTP ack.
   Replay and live completion share a digest of app, run and finish time.
   Continuing a run reuses its ID; only its latest finish is stored for replay.

## Transport surfaces

| Caller      | Channel                        | Allowed events                                                      |
|-------------|--------------------------------|---------------------------------------------------------------------|
| Renderer    | `ipcMain.on('analytics:report')` | `RENDERER_ALLOWED_EVENTS` (`services/analytics/types.ts`)            |
| Capacitor / remote | `POST /api/analytics/report`   | the same `RENDERER_ALLOWED_EVENTS` set, imported from the same module |
| Main-native | `analytics.track(...)` direct  | full event catalogue                                                |

HTTP-mode clients batch in the renderer (`renderer/api/analytics-batch.ts`):
reports are queued synchronously (so one reported during unload still makes
the final flush) and leave together after 5s, when 50 are queued, or when the
page is hidden/unloaded, so a burst no longer takes connection slots from the
page's own requests. Only the hide/unload flush uses `keepalive` — a keepalive
request needing a CORS preflight (Capacitor) is unreliable. The route accepts
a batch `{ events: [...] }` (each report must be an object with plain-object
properties and an allow-listed name — disallowed names are logged once each
and skipped — at most 100 per request) as well as the single `{ event, properties }` older clients send;
a client that gets the single-report 400 back from an older server falls back
to single reports for the rest of the session.

`RENDERER_ALLOWED_EVENTS` is defined once and imported by both the IPC
handler and the HTTP route — it used to be a private constant duplicated
in `ipc/analytics.ts`, which meant the HTTP route accepted any event name a
remote/Capacitor client sent. Keeping one definition makes drift a compile
error (whichever side forgets the import) rather than a silent capability
gap between transports.

Chat counting lives in the shared service layer (`agent/send-message.ts`,
`apps/runtime/app-chat.ts`), not in the IPC handlers: desktop IPC, remote
HTTP and IM inbound all converge there, and a handler-level call site
silently loses whichever transport it isn't attached to. The same rule
applies to `mcp.connect` (lives in `mcp-manager.ts#testMcpConnections`,
not the IPC handler) and the settings switch events (live in
`ai-sources/manager.ts#switchCurrentSource/switchCurrentModel`, not
`ipc/config.ts`) — anything reachable from more than one transport must be
counted below the transport layer or one transport silently drops out.

`dispatch-inbound.ts` additionally counts `message.received` at the top of
`dispatchInboundMessage`, before every gate that can end the call early
(owner-claim, replyScope, `/stop`, `/clear`, busy-buffer). The gap between
this arrival count and the `message.sent` turn count downstream is
messages the channel accepted but never handed to the engine — it is
**not** a proxy for permission denials: owner/guest policy restricts what
an accepted turn's tool calls may do, it does not drop the turn itself.

The IPC + HTTP handlers both validate the payload shape, enforce the
renderer-allowed event whitelist, and forward to `analytics.track()`. Event
names outside the whitelist are rejected at the boundary.

## Bootstrap & shutdown ordering

Startup (`main/index.ts` + `bootstrap/extended.ts`):

1. `app.whenReady()` → create window.
2. `ready-to-show` → `setImmediate(() => { initializeExtendedServices(); initAnalytics(); })`.
   Server mode has no window, so `bootstrap/server-mode.ts` calls
   `initAnalytics()` itself after extended services, without awaiting it — a
   telemetry backend outage must not delay the server becoming reachable.
3. `initializeExtendedServices()` registers IPC (`registerAnalyticsHandlers`)
   synchronously, then kicks off `initPlatformAndApps()` async.
4. `initPlatformAndApps()` inits AppManager and Runtime, calls
   `installAppsSubscribers(...)`, and kicks off `runStartupSnapshot(...)`
   fire-and-forget.
5. `runStartupSnapshot()` awaits `analytics.whenSettled(10s)` before
   emitting, so it never loses data to the init race.

Shutdown (`cleanupExtendedServices`):

1. `shutdownAppRuntime()` — deactivates apps, any trailing
   `RunFinishedEvent`s are still delivered to subscribers which enqueue
   them into the telemetry batch.
2. `shutdownAppManager()`.
3. `analytics.destroy()` — telemetry provider flushes the queue with a
   bounded 3s budget, then all providers release.

## Config keys

`config.analytics`:

| Field                | Meaning                                                             |
|----------------------|---------------------------------------------------------------------|
| `userId`             | Desktop install UUID, or server instance hostname in the outbound event only |
| `lastVersion`        | Last launched app version (drives `app_install`/`app_update` events)|
| `lastSnapshotRunId`  | Watermark for `app.run.replay` — most recent replayed runId         |
| `lastSnapshotTs`     | Watermark for `app.run.replay` — most recent replayed finishedAt    |

Provider identifiers (read from `product.json` at runtime via
`getAnalyticsConfig()` / `getTelemetryConfig()` — per-variant configuration
committed in the variant repo, never build-time env injection):

| product.json field         | Provider  |
|----------------------------|-----------|
| `analytics.ga.measurementId` | GA4     |
| `analytics.ga.apiSecret`     | GA4     |
| `analytics.baidu.siteId`     | Baidu   |
| `telemetry.endpoint`         | Telemetry |
| `telemetry.apiKey`           | Telemetry |

In server mode only, `HALO_TELEMETRY_ENDPOINT` / `HALO_TELEMETRY_API_KEY` take
precedence over the two telemetry fields: a container image is built once and
deployed against different backends. The desktop never reads them.
| `telemetry.collectHostIdentity` | Telemetry (gates `UserContext.hostIdentity`, see above — not a provider identifier) |

A missing/empty value disables the corresponding provider cleanly — its
`init()` sets `_initialized = false` and `track()` becomes a no-op.
Open-source builds omit both blocks entirely. Release builds validate the
fields via `scripts/release/verify-inputs.mjs` (declared per variant in
`build-manifest.json.requiredProductFields`).

## Extension points

- **Adding a provider**: implement `AnalyticsProvider`, declare whether it
  serves `product`, `diagnostic` or both via `purposes`, register in
  `AnalyticsService.initProviders()`, add its identifier fields to the
  `product.json` schema/`ProductConfig` and read them in
  `loadProviderConfig()`. A product channel that must hide fields from the new
  team events implements `project()`; existing events should pass through
  unchanged.
- **Adding an event or a property**: register the name in
  `AnalyticsEvents` and extend `EVENT_WHITELIST` in `providers/telemetry.ts`
  or the scalar schema in `providers/usage-batch.ts` for ledger events.
  Register sensitive keys and scoped aliases in `providers/telemetry-fields.ts`.
- **Adding a renderer event**: the above, plus `RENDERER_ALLOWED_EVENTS`
  in `ipc/analytics.ts` — events outside it are rejected at the IPC/HTTP
  boundary.
- **Adding a subscriber domain**: add a new file under `subscribers/`
  following the pattern of `apps.subscriber.ts` — return an unsubscribe
  function, isolate every handler with try/catch.

Exercise each affected entry point with a mock collector. Verify required
fields arrive and sensitive fields are absent unless explicitly allowed for
that build and destination.
