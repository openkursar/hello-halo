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
├── team-events.ts           # Team usage event contract + stable event ids
├── product-projection.ts    # Fields ordinary product channels may receive
├── index.ts                 # Public re-exports
├── snapshot.ts              # Startup snapshot + run replay (one-shot per launch)
├── providers/
│   ├── base.ts              # BaseProvider: timeout / retry / safeTrack / logging
│   ├── ga.ts                # Google Analytics 4 (Measurement Protocol)
│   ├── baidu.ts             # Baidu Tongji
│   └── telemetry.ts         # Self-hosted batched provider (three-layer sanitize)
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

**Not covered by the sanitize pass below.** `context` is sent as a single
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
| Telemetry | POST /v1/events | in-memory queue | debounce 5s + size 100 + destroy() | **double pass** |

The Telemetry provider applies a three-layer sanitize pass (order matters):

1. **Global blocklist** (`BLOCKED_KEYS`) — absolute. Drops every
   content / token / secret / path key regardless of any other rule.
   Last line of defence against accidental additions.
2. **Per-event whitelist** (`EVENT_WHITELIST`) — keep only listed keys
   for known event names. When the name is absent, every key not in
   BLOCKED_KEYS is kept (used for the `action.*` family).
3. **SENSITIVE_KEYS gate** — user-authored / user-identifiable keys
   (`specId`, `spaceName`, `modelName`, `sourceName`, `mcpId`, `skillId`,
   `imBotName`, `inputTokens`, `outputTokens`, `errorCode`) are dropped
   unless the product variant explicitly opted-in via
   `product.json.telemetry.allowedSensitiveFields`. The same gate covers
   identifiers nested inside array values, which the key-level pass cannot
   reach: `toolCalls[].name` is folded into a single `mcp__<redacted>`
   bucket (counts summed) unless `mcpId` is permitted, and `skillCalls` is
   dropped entirely unless `skillId` is permitted.

Open-source builds omit the product `telemetry` block entirely, so
`allowedSensitiveFields` is empty and every SENSITIVE_KEY is dropped at
sanitize time — in addition to the empty-endpoint provider-disabled
safety net. Enterprise / internal builds typically allow the full
SENSITIVE_KEYS set so internal dashboards can show readable spec names,
model usage, token consumption, etc.

Collection points never apply privacy policy themselves — `flushToolStats`
in the agent layer reports raw tool names, and the provider decides what
may leave the process. A gate implemented at the collection point cannot
be varied per product variant and drifts out of sync with the naming
convention it filters on.

### Team usage reports (`team.*`, `digital_human.communication.*`)

Team activity is product behavior, so these are product events: `analytics.track`
from the collection point, no feature flag, no field-completeness gate and no
old-team backfill. A product channel's `project()` decides which fields it may
see; run and roster events reach product channels, while per-message
communication is collected for the authorised collector only (see below).
Existing events pass through unchanged, so GA/Baidu keep exactly the payloads
they had before this feature.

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
| `team.member.run.started` / `.finished` | A team-session turn actually starts / ends. One per engine turn, however many model/tool rounds it makes. | `teamId`, `teamName`, `appId`, `runId`, `triggerType` / `status`, `durationMs` |
| `digital_human.communication.message` | A human message is accepted by the receiver, a digital human's reply/question is written or accepted by the platform, or a directed teammate message is accepted by its target. | `messageId`, `scope`, `teamId?`, `teamName?`, `sender*`, `recipient*`, `channel`, `imProvider?`, `messageKind` |

Collection points follow the delivery boundary, not the click:

- **Roster** — `apps/team/roster-reporting.ts`. Only a locally hosted, formal
  team (not a joined replica, not an ephemeral collaboration) reports. The
  persisted `teams.roster_revision` advances with each reported change. There is
  no old-team baseline: an existing team enters the report on its first roster
  change. A dissolve is emitted only after the rows are actually deleted.
- **Runs** — `apps/runtime/app-chat.ts` emits a start immediately before the
  engine turn is sent (after queueing, so a message held back before dispatch
  never counts), and a finish in the turn's `finally`. A team timeout maps to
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

Every emitted run event carries both `appId` (UUID — the dashboard
aggregation key) and `specId` (human-readable spec.name — display tag,
gated by the SENSITIVE_KEYS framework). `specId` is reverse-looked-up
from `appManager.getApp(evt.appId)` because the runtime events do not
carry it directly. Finished runs also carry `tokensUsed`. Automation runs
drive their own stream loop in `apps/runtime/execute.ts`; that loop feeds
the shared model-call observer (see below), so they now produce
`llm.invocation` too.

All subscribers are `void analytics.track(...)` — never awaited, never
throw into the business path. Error details are reduced to a short
`errorCode` via the shared `deriveErrorCode()` helper in
`error-code.ts` (first colon / whitespace-delimited token, capped at 48
chars); the full error message never leaves the main process and even
the short code is gated by SENSITIVE_KEYS.

### Model + tool observability

`llm.invocation` is emitted by the shared model-call observer in
`src/main/services/agent/model-call-telemetry.ts`, not by a consumer.
The chat consumer (`stream-processor.ts`) and the headless automation-run
consumer (`apps/runtime/execute.ts`) both feed it raw session frames, so
one call reports once whichever path produced it. Calls are held per
message id until the turn ends, so interleaved parent/sub-agent frames
settle separately; synthetic frames are skipped.

Sub-agent calls are ordinary calls: there is no sub-agent field and no
filter. `modelName` is the model the call's frame reports (`message.model`,
the engine's model id), falling back to the session display model when the
frame names none. Engines that report only a vendor id therefore group by
that id; it is not reinterpreted as a display name. `durationMs` is the
call's own first-frame (or `message_start`) to last-frame span, not the
interval since the previous report. A `message_delta` belongs to the latest
`message_start`; a delta with no id cannot be attributed when sub-agent
streams interleave — the frame contract's limit, not guessed around.

Failed requests told as assistant frames are skipped. When a turn fails
without any successful call, one `status:'error'` row is emitted; a call
without usage still emits its count. Known limitation: dsh gives each
content block a new message id, so one dsh call can appear as several rows
(existing chat behavior, now also in runs); failed/retry attempts that
report usage only on a synthetic error frame are not merged.

| Source point                      | Emitted analytics event   | Rate          |
|-----------------------------------|---------------------------|---------------|
| Each observed model call          | `llm.invocation` (status:'ok')   | Per model call |
| Turn ends failed before any successful call | `llm.invocation` (status:'error') | Once per turn |
| processStream end                 | `tool.usage_summary`       | Once per turn  |

`source` is `agent` for space chat, `app-chat` for digital-human chat, and
`app-run` for a headless run. `appId` is present where the path knows the
digital human; `channel` separates IM / HTTP / native traffic for the same
digital human. Sessions created for connection validation, and one-shot
`query()` work (memory consolidation, MCP connection tests), do not pass
through either consumer and are outside this event's scope.

`llm.invocation` includes `modelName` and token counts — all sensitive
and gated. `tool.usage_summary` aggregates `agent:tool-call` and
`agent:tool-result` events keyed by conversationId, then drains via
`flushToolStats(conversationId)` at the end of every processStream
invocation. The flush also fires on the `agent:error` path in
`send-message.ts` so the in-memory stats map can never leak entries
when a turn aborts before processStream returns.

Chat events carry `source` / `appId` / `channel`, derived from the
conversationId via `parseAppChatKey`: digital-human sessions are
channel-qualified (`app-chat:{appId}:{channel}:{chatType}:{chatId}`), so
the appId must be parsed out rather than sliced off the prefix, and the
channel separates IM / HTTP / native traffic for the same digital human.
A headless run passes `source: 'app-run'` and its `appId` explicitly; its
`conversationId` is the run's session key.

`tool.usage_summary` additionally carries `skillCalls` — every skill
invocation arrives as the same `Skill` tool name, so which skill ran is
read from the tool input at collection time.

### MCP connection test (`mcp.connect`)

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
| `errorCode`  | `deriveErrorCode(error)` — gated by SENSITIVE_KEYS |

Use `area` as a stable bucket for dashboards. `errorCode` is sensitive
and dropped for open-source builds.

### Startup snapshot (`snapshot.ts`)

Runs once per launch after both AppManager and Runtime are initialized
**and** after `analytics.whenSettled()` resolves. Emits:

1. `installed_apps.snapshot` — the current population of non-uninstalled
   automation apps (summaries only: appId, specId, type, version, status,
   installedAt). `specId` rides inside the `apps[]` array, out of reach of
   the key-level SENSITIVE_KEYS pass, so the provider's sanitize step
   strips it per-element (`sanitizeAppSummaries`) unless the build's
   `allowedSensitiveFields` includes `specId` — mirrors `toolCalls[].name`.
2. `app.run.replay` — one event per `automation_runs` row whose
   `finishedAt > lastSnapshotTs` and whose status is terminal
   (`ok | error | skipped`). Bounded by `MAX_RUNS_PER_APP=200` and
   `MAX_REPLAY_EVENTS=2000`. On success the watermark advances to the
   latest finished run shipped.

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
  `AnalyticsEvents` and add/extend its `EVENT_WHITELIST` entry in
  `providers/telemetry.ts`. A property missing from the whitelist is
  dropped silently at flush time with no log line — the whitelist is the
  step that is easy to forget and impossible to notice afterwards. If the
  new key is user-authored or user-identifiable, add it to
  `SENSITIVE_KEYS` too, and expect it to ship only where
  `product.json.telemetry.allowedSensitiveFields` permits it. When a key has an
  established non-sensitive meaning under another event (`appId`, `runId`),
  use `EVENT_SENSITIVE_KEYS` to gate it for the new event only.
- **Adding a renderer event**: the above, plus `RENDERER_ALLOWED_EVENTS`
  in `ipc/analytics.ts` — events outside it are rejected at the IPC/HTTP
  boundary.
- **Adding a subscriber domain**: add a new file under `subscribers/`
  following the pattern of `apps.subscriber.ts` — return an unsubscribe
  function, isolate every handler with try/catch.

Exercise each affected entry point with a mock collector. Verify required
fields arrive and sensitive fields are absent unless explicitly allowed for
that build and destination.
