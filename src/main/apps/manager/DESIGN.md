# apps/manager -- Design Decisions

> Module owner: apps/manager
> Date: 2026-02-21
> Status: Implementation

---

## 1. Module Role

Pure data/persistence layer for App lifecycle management.
Consumed by `apps/runtime` (activation, status updates) and renderer (IPC for UI).
Does NOT execute Apps, trigger scheduling, or call Agents.

`onAppAuthorityChanged` announces effective permissions, tool exclusions, space
memory access or workspace changes after persistence. Runtime consumers may
invalidate previously granted work; the manager neither executes cancellation
nor knows the consumer's request identities. No-op saves emit nothing.

---

## 2. Key Design Decisions

### 2.1 State Machine for Status Transitions

**Decision**: Implement an explicit allow-list state machine rather than free-form status updates.

**Rationale**: Prevents illegal transitions (e.g., `error` -> `waiting_user` directly) which
would indicate bugs in `apps/runtime`. The state machine is small and well-defined:

```
          install()
             |
             v
         [active] <--------- resume()
           |   |                ^
   pause() |   | updateStatus() |
           v   v                |
       [paused] [error] --------+--- (via resume after fixing)
           |       |
           |       v
           |  [needs_login] ----+--- (via resume after re-login)
           |       |
           +-------+
                   |
                   v
           [waiting_user] ------+--- (via resolveEscalation -> active)
```

Valid transitions:
- `active` -> `paused`, `error`, `needs_login`, `waiting_user`
- `paused` -> `active`
- `error` -> `active`, `paused`
- `needs_login` -> `active`, `paused`
- `waiting_user` -> `active`, `paused`, `error`

Any other transition throws an `InvalidStatusTransitionError`.

### 2.2 pendingEscalationId -- Decoupled from runtime tables

**Decision**: Store `pendingEscalationId` as an opaque `string | null` rather than a FOREIGN KEY
to `activity_entries.id`.

**Rationale**: The architecture doc suggests this field points to `activity_entries.id`
(an `apps/runtime` table). Having a cross-module FK creates a tight coupling and circular
dependency between manager and runtime schemas. Instead:
- Manager stores it as a plain TEXT column with no FK constraint.
- Runtime is responsible for keeping it semantically valid.
- On uninstall, runtime cleans up its own tables (CASCADE on `app_id`).

**Not the authority on what is pending.** An app can hold several unanswered questions at
once (one per escalating run), which a single id cannot express; this column only names the
most recent one, for display. Whether the app is waiting, and which question an answer
belongs to, are both resolved against `activity_entries` in `apps/runtime`. Treating this
column as the authority is what once let a second run auto-close the first run's question.

### 2.3 Uninstall: Default Preserve, Optional Purge

**Decision**: `uninstall(appId, options?)` with `options.purge?: boolean` (default `false`).

**Rationale**: The architecture doc says "default preserve work directory". However, users
may want a clean uninstall. Adding `purge` as an opt-in flag satisfies both cases without
breaking the default contract. Runtime should call `deactivate(appId)` before uninstall.

`onAppLocationChanged` distinguishes moves and temporary unavailability from
hard deletion, including rows removed by retention. `listInstalledPeople`
checks a batch of IDs against one workspace without loading installation records.

### 2.4 userConfig Validation

**Decision**: Manager does NOT validate `userConfig` against `config_schema`.

**Rationale**:
- The caller (IPC layer or runtime) is responsible for validation before calling `updateConfig`.
- Manager is a data layer -- it persists what it is told.
- Validation logic belongs in the IPC handler or a shared utility, not in the persistence layer.
- This avoids coupling manager to the Zod schema details of `apps/spec`.

### 2.5 Space Isolation

**Decision**: the installation UUID identifies an App instance. Install rejects a
same-spec/scope duplicate; skills and MCP servers also enforce scope uniqueness in
SQLite. Digital humans moved from different spaces may share a spec name in one
space: neither a move nor deletion of their previous space may erase or replace
another person. Their UUIDs, directories, configuration, memories and histories
remain independent. Migration 11 narrows the scope unique indexes to resources,
without changing existing installation IDs or definitions.

**Only MCP servers and skills may be global** (`space_id` is nullable for them). A digital
human (`type: 'automation'`) always belongs to a space: its working directory, memory and
conversations all resolve through one. `install` and `moveToSpace` reject a null space for
automation with `AutomationSpaceRequiredError`. Callers that receive a nullable space from a
user (package import, store install) resolve it with `resolveInstallSpaceId`
(`shared/apps/install-scope.ts`), which falls back to the Halo space for a digital human.
There is no migration for rows written before this rule.

A name may be an imported or automatically composed label, not a name chosen by
its owner. `installed_apps.name_source` (v12) starts null for legacy rows. Only
the registry and built-in loaders attest a catalog install; neither a raw spec's
`store.install_source` nor an import is proof. A changed name in an owner edit
is recorded atomically with the spec and carried to local rename listeners.
Other renames clear provenance, unrelated edits retain it, and a replacement
installation starts with its own source. This is not permission to upload.

### 2.6 Event Notification: Callback Array Pattern

**Decision**: Use a simple callback array pattern (not EventEmitter) for `onAppStatusChange`.

**Rationale**: Consistent with the project's existing pattern seen in:
- `platform/background` -- `onStatusChange` uses a handler array with unsubscribe function
- This is simpler and more explicit than Node.js EventEmitter for single-event patterns.

### 2.6a MCP Change Event Carries Per-App Details

**Signature**: `onMcpAppsChange((spaceId: string | null, change?: McpAppChange) => void)`
where `McpAppChange = { appId, specId, action }` and `action` is one of
`installed | uninstalled | reinstalled | paused | resumed | updated | moved | status | tools | context`.
`tools` means only the server's tools were turned on or off: sessions are rebuilt,
the connection is not probed again. Client writes to `disabledTools` replace
all tool choices with exact original names, stored as `disabledToolNames`.
Previously stored `disabledTools` values remain legacy choices. In the same
write the card can retain a subset via `legacyDisabledTools`, never add one.
The client read view exposes both kinds through the existing `disabledTools`
field and distinguishes them for the card. No database backfill or new IPC
route is needed.
`context` means only the MCP service's Halo SDK loading preference or capability
description changed (`userOverrides.mcpContext`). Only Halo sessions consume it;
it does not invalidate other engines or trigger a connection probe. A combined
tool-permission and context change uses the stronger `tools` event once.
The `McpAppChange` type lives in `services/app-bridge.ts` (type-only import here,
erased at runtime) because its consumers are on the services tier.

**Rationale**: The original space-only payload was enough for session
invalidation, but per-server subscribers need to know *which* server changed
and *how*: the agent's MCP status cache drops the entry on `paused`/`uninstalled`
(prevents stale "connection error" surviving a reinstall) and triggers a native
connection probe on `installed`/`reinstalled`/`resumed`/`updated`/`status`
(see `services/agent/mcp-probe.ts`). Every `emitMcpChange` call site in
`service.ts` must pass the change details; `change` stays optional only so
space-level handlers can ignore it.

### 2.6b Applying an App's Own Config Changes to Its Chat

MCP context preferences live in the existing `user_overrides_json`, never in
`userConfig` (which is passed to MCP processes as environment). The shared
`mcp-context` contract merges only `loading` and `summary`, rejects unknown
fields, and clears individual overrides with null. An absent loading preference
means on demand; blank descriptions restore automatic metadata. Descriptions
are bounded at 512 Unicode code points. No row backfill or schema migration is
needed for this optional JSON field. Upgrades, moves and reinstalls retain it
with the other per-installation overrides.

An optional `userOverrides.engineId` is the digital human's explicit engine
preference. Only automation apps accept a recognized engine id; clearing it
restores the default for new sessions. This is a plain override write, with no
runtime event or forced interruption. Runtime owns the next safe session handoff,
and a running task retains its original engine.

Engine/account/model writes from IPC and HTTP share `app.controller` preflight:
the selected engine must accept the account's actual model protocol. It reads
local source metadata without refreshing credentials, then rejects concurrent
selection changes before saving. The manager also checks known incompatible
explicit pairs with the shared protocol policy. Unrelated preferences remain
editable even when an existing engine/account selection needs repair.

**Decision**: The manager emits no event for this. Changing permissions, user
config, or a spec field is a plain store write.

**Rationale**: A chat session's defining inputs (system prompt, MCP server set,
guest permission envelope) are fingerprinted at creation and re-checked on every
send (`computeSessionInputsFingerprint`, `services/agent/session-manager.ts`).
A session whose inputs no longer match is torn down and rebuilt before the
message is dispatched, so a config change lands on the next message with nobody
notifying anybody. That path is declarative and self-healing; a parallel
manager→runtime notification would be a second, weaker answer to the same
question, able only to duplicate what the fingerprint already guarantees.

Interrupting an in-flight turn is a separate and explicitly manual concern —
`restartAppChat(appId, { interruptActive: true })`, reachable only from the
"Restart agent" IPC/HTTP path.

### 2.7 Migration Namespace

**Decision**: Use `'app_manager'` as the migration namespace.

**Rationale**: Consistent with the test example in `database-manager.test.ts` which already
uses `'app_manager'` as a namespace. Follows the underscore convention used by other modules.

Version 3 rebuilds `installed_apps`, a parent of runtime and other modules' records.
Its historical SQL is unchanged, but its execution metadata declares
`foreignKeys: 'rebuild'` so the store suppresses cascading deletion during the
atomic copy/drop/rename and rejects newly broken references before commit.
This protects profiles that have not crossed version 3; it cannot recreate records
already deleted by an earlier build without restoring a retained backup.

### 2.8 App Work Directory Structure

A digital human's memory and transcripts live together in its current space.
Runtime owns stopping work and closing admission before relocation; the manager
owns the asynchronous, journalled merge of app-owned directories. The person's
location and runtime's environment rewrites commit in one synchronous SQLite
transaction. A failure before that commit restores both directories; an interrupted
operation is recovered from `app_data_relocations` before work is admitted.
Committed cleanup may be retried without undoing a completed move. Project folders,
skill files and knowledge-base bindings are never relocated by this operation.

`data_path` (migration 8) is retained only to read and repair older split layouts.
A completed relocation clears it. Missing legacy storage falls back to the current
space rather than making a person unusable; unreadable storage is an error, not
proof of missing memory. `relocateAutomationData` commits the location and its
synchronous `commitEnvironments` callback in one transaction, then emits authority
changes. Skills and MCP scope changes retain their resource-specific behavior.

```
{space.path}/.halo/apps/{appId}/          -- App root work directory
{space.path}/.halo/apps/{appId}/memory/   -- App memory directory
{space.path}/.halo/apps/{appId}/memory.md -- App memory file (created by memory module, not us)
```

`getAppWorkDir(appId)` returns the root. It ensures the directory exists (auto-creates).

### 2.9 updateStatus: Separate from pause/resume

**Decision**: Expose `updateStatus(appId, status, extra?)` as a general status setter
(used by runtime for `error`, `needs_login`, `waiting_user`), while `pause()` and `resume()`
are convenience wrappers that enforce specific transitions.

This keeps the interface clean:
- `pause(appId)` -- user action, only from `active`
- `resume(appId)` -- user action, from `paused`/`error`/`needs_login`
- `updateStatus(appId, status, extra)` -- runtime action, for `error`/`needs_login`/`waiting_user`

### 2.10 updateLastRun

**Decision**: Add `updateLastRun(appId, outcome, errorMessage?)` as a dedicated method
for runtime to record execution results. This is cleaner than overloading `updateStatus`.

### 2.11a Install Conflict — Skill vs Automation/MCP

**Decision**: `install()` reuses a skill only when its provenance, command name
and complete current package bytes match. Different content from that same source
at the same name/scope is an `AppAlreadyInstalledError`, never an implicit upgrade.
Every origin shares one skill folder per scope, so a different source (or the
user's own skill) at the same command name in the same scope is likewise refused
and never overwritten; an identical package already standing there that no live
installation owns is adopted. Reuse preserves status, configuration and version. Derived
localized command-name collisions between different authored names retain their
numeric suffix behavior. Automation/MCP duplicate installations remain conflicts.

`spec.name` is the command name; `specId` is the installation key under the existing
scope uniqueness constraint. New managed keys use `skill:<source-sha256>:<name>`.
The source hash covers classified origin, slug, registry ID and repository, never
content or version. Bundled dependencies without a slug share an origin, so unequal
same-name packages conflict rather than being merged. The built-in skill slug
namespace remains a separate origin. Personal records use the name unless a legacy
managed record occupies it, in which case the personal source gets its own namespace.
Old name-keyed records remain readable and reusable without rewriting their keys;
matching scans only lightweight records in the requested scope. Edits and moves
preserve keys unless the command is explicitly renamed or a legacy bare key would
collide with another source in the destination. Either transition keeps or assigns
the source namespace. Same-source/name target records, including tombstones and
legacy keys, block moves. The skill library's stricter name-wide move preview remains
unchanged.

Explicit skill replacement is a separate product operation in `apps/skills`:
validate a selected file and revision, replace the complete package, then commit
its metadata with `updateSkillRecord`. Legacy `updateSpec` still supports explicit
edits/replacement. Skill folders are named by command name, never by `specId` or
installation ID. Effective command priority belongs to `apps/skills`, not to the
persistence key.

An explicit reinstall may recreate a deleted managed package from its stored
content, or install an incoming package into an absent destination. A personal
record never recreates missing files from SQLite. Registry dependency installation
checks inactive/deleted choices before calling install, so installing another
person cannot silently revive them. Unmigrated active records must first pass
through scope-bounded migration.

An explicit import of an MCP connection is different from another `install()`.
`importMcpConnection(spaceId, spec, userConfig)` takes a normalized MCP spec and
owns the scope/name conflict decision. A name occupied by another app type is
an error; a missing or previously uninstalled MCP follows `install()`. For an
installed MCP it replaces only the complete `mcp_server` object and complete
user configuration. CLI import forwards the user's **Overwrite** choice to
this command; transport does not choose between installation and update.

For an installed MCP, the manager validates the resulting spec and applies the
same command policy as `updateSpec`. One SQLite statement writes both JSON columns, then one
existing `updated` notification lets consumers read the complete new pair.
A failed write emits no notification and leaves both values intact. The edit
preserves identity, scope, status (including paused), permissions, overrides,
other spec fields, the author's original and associated records. It does not
uninstall, reinstall or change the duplicate-install policy. User configuration
retains its existing replacement semantics without new schema validation.

### 2.11 Built-in Apps (VSCode-style bundled digital humans)

**Decision**: Bundle "built-in" digital humans with the build itself, install
them into the regular `installed_apps` table, and protect them from
permanent deletion. Mark them with `spec.store.install_source = 'builtin'`.

**Rationale**: Different product variants (open-source vs enterprise
variants) ship different default app sets. Hard-coding the spec content in
TypeScript would explode the source files and break maintainability; routing
through the App Store at first launch would require network connectivity. The
bundled-and-managed approach mirrors VSCode's built-in extension model:

- **Source of Truth** lives in an external repository per variant
  (e.g. `../digital-human-protocol-<variant>/packages/digital-humans/`), declared
  in `product.json` under the new `builtinApps` field.
- **Build-time sync**: `scripts/sync-builtin-apps.mjs` copies each declared
  app folder into `resources/builtin-apps/<specId>/` and writes a
  `manifest.json`. Runs automatically as a `prebuild` npm hook so any
  `npm run build` flow is covered. The destination is `.gitignore`d so the
  open-source repo never carries enterprise content.
- **Runtime loader**: `builtin-loader.ts` scans `resources/builtin-apps/` as
  a Tier-3 idle task, installs missing entries via the standard
  `appManager.install()` path (so all existing IPC, runtime, and analytics
  hooks just work), refreshes `spec_json` when the bundled version moves
  forward, and garbage-collects rows whose `specId` no longer appears in the
  manifest. It runs only when the bundle differs from the one its last
  complete run applied (`bundle-seed-stamp.ts`, keyed by app version + the
  manifest; `builtin-skills.ts` uses the same stamp keyed by its SKILL.md
  set) — an idle task still blocks the main thread, and an unchanged bundle
  has nothing to do. Within a run, installed rows are read once, since
  `listApps()` parses every row's spec including bundled skill files.
- **User state preservation**: `userConfig`, `userOverrides`, and `status`
  live in DB columns that the loader never touches when refreshing. A newer
  bundled version goes through `service.upgradeSpec` (2.13), so the user's
  edits to the definition survive it as they survive a store upgrade; the
  runtime reschedules the app on that upgrade (2.13), not the loader.
- **Identity**: an installed built-in is found by its spec id, which is its
  name. A user may rename a digital human, which changes both; the loader then
  recognises the row by what a rename leaves alone — the bundle's store slug,
  or the name in its author's original (2.13) — and GC spares it the same way.
  A built-in matching by name but carrying another bundle slug is a different
  built-in renamed to that name, and is not taken for the entry.
  Matching by name alone installed a second copy at the next bundle change and
  garbage-collected the renamed one, memory and all.
- **Disable semantics**: a "uninstall" on a built-in is a soft uninstall
  (status=`uninstalled`); the loader respects it across launches. Standard
  `reinstall` flow re-enables. This matches VSCode's per-user disable flag.
- **Hard-delete protection**: `service.deleteApp()` rejects built-ins with
  `BuiltinAppProtectedError` so a UI bug or curl call cannot wipe a built-in
  whose row would just respawn on next launch. The loader's GC sets a
  process-level bypass flag (`isBuiltinGcInProgress()`) when it legitimately
  needs to remove an obsolete built-in.

**Why not pure scanner / virtual entries?** A scanner-only design (no DB row,
merge in `listApps`/`getApp`) would have to rewrite ~40 caller sites across
IPC, runtime, services, and analytics — all of which currently assume a
single source of truth (the `installed_apps` table). The chosen design
achieves the same UX (auto-install, auto-upgrade, protected delete, user-
controlled disable) with zero changes to those callers.

**Performance**: The loader does N spec.yaml reads + N JSON parses per launch
(N = number of bundled apps, typically ≤10). For unchanged builds this is
~10–20ms total, all of which runs in the idle queue and never blocks the UI.

### Skill file authority and lifecycle

`skill-lifecycle.ts` owns manager skill file mutations through the public
`services/skills` API. It writes complete bounded packages before publishing an
installation record; database failures roll back newly created files or restore the
previous package. Editing instructions alone uses the content-only writer and
leaves supporting files untouched. Scope changes move current files with revision
checks and restore their old location if the record write fails.

Every skill lives in the user's `.agents/skills` of its scope (home for global, the
workspace folder for a workspace); Halo keeps no private skill folder. Personal skills
(`manual`, or no slug/source) record metadata only: no `skill_content`, `skill_files`
or `skill_assets`. `getApp` reads current personal files for legacy detail/publishing;
missing/unreadable files return metadata with a warning, never stale instructions.
Store, digital-human dependency and built-in packages also retain their contents in
the record, so an explicit reinstall can recreate a deleted package. The installation
state carries a `digest` of the files Halo last wrote; an author upgrade treats files
that no longer match it as the user's own edit and keeps them. A skill recorded under
the retired private roots (`<Halo data>/skills`, `<space>/.halo/skills`) is relocated
lazily by `apps/skills` migration when its scope is read.

`userOverrides.skill` is versioned internal installation metadata. Public
`updateOverrides` rejects the field, including null; external clients cannot inject
file paths. `updateSkillRecord(appId, { spec?, skill?, spaceId?, status? })` is a
record-only atomic commit for `apps/skills` after its validated file operation.
`listSkillRecords(spaceId)` returns exactly one scope, including tombstones and
legacy recovery records, with package bodies removed in SQL before deserialization.
Neither operation scans directories or reads package bodies.

Pause/resume changes availability without deleting or rewriting files. Skill
uninstall/delete sends only its recorded file/package/link to OS trash, once per
in-flight deletion, then retains a deleted tombstone; trash failure never falls
back to permanent deletion. Legacy records without file ownership must use recovery
before deletion, and no skill record is automatically pruned. Deleting a space
keeps every skill file, since they sit in the user's folders; only the records go.
Removing a digital human never cascades into its skill dependencies; recorded
owner labels may remain as provenance. Owners are identified by `(kind, id)`;
legacy owner metadata without a kind is read as `digital-human`.

`reconcileManagedToolSkill`, `removeManagedToolSkill` and `listManagedToolSkillIds`
are the host lifecycle for generated CLI skills. A tool's skill folder is one
folder in the personal skill folder shared by every Halo installation on the
computer; each installation keeps its own record of it (one per tool and skill
name). The folder carries Halo's mark, `.halo-tool-skill.json`, which a skill
package as read leaves out (services/skills `HALO_SKILL_MARK`): it is in no
digest, the library never lists, exports or shares it, and a library edit that
rewrites the whole package drops it, so the folder becomes the user's. The mark
holds the installations using it (a key derived from each data
folder, with the files its content depends on), what Halo last wrote (`digest`,
plus `pending` while a write is under way, so an interrupted write is not taken
for a user's edit), the content key and the files that content depends on (the
tool supplies them: its launchers and the runtime they run). A folder
counts as Halo's only while its files are what the mark says; any other folder
of that name, edited or foreign, is the user's and is never written or removed
(the manager logs it and manages nothing). An installation finding a marked
folder adopts it as it is (another installation, or itself after a data-folder
reset, wrote it) and takes what another installation wrote as its own baseline.
A record also takes the folder at its path whenever that folder is exactly what
its mark says: it joins a folder another installation published while its own
install waited, and takes back a folder it gave up (an older Halo that does not
know the mark gives a shared folder up without touching it). This happens only
during a sync, at its start and before any "files no longer match" decision; a
folder the user edited never equals its mark, and one the user deleted, moved,
shares with another owner or has a personal namesake of is never taken.
It rewrites the folder only when its content key differs or the files the folder
names are gone (`listStaleToolSkills`, which the tool-skill sync treats as
changed); otherwise it only adds itself to the mark, and leaves an unchanged
mark as it is. A new mark is written in the staging folder and renamed in, so
nothing temporary is ever left in the skill folder. Removal takes this
installation out of the mark and trashes the folder only when no live
installation (one whose named files still exist) is left. Withdrawal moves a
verified package to staging before attempting trash. If trash is unavailable,
the uninstalled record retains its removal intent; another withdrawal can retry,
and an explicit re-enable may republish a verified matching package. If another
installation has published a verified copy of the same tool since then, cleanup
still targets only the staged copy. Re-enable joins the visible package through
the ordinary shared-folder checks. The old folder is never restored merely
because trash failed. The mark records the
identity, size and timestamps of the verified guide before first publication
and on updates. The stale check repairs a missing identity only on a verified
shared package in use here. It preserves the current writer's content, launchers
and users. Only a missing dependency makes an unchanged tool rewrite its guide.
The staged package must fit the entry and byte limits including the final mark
before registration or replacement intent.
Discovery caches only the guide stamp keyed by the mark's identity and checks
the guide itself on each lookup, without reading attachments. This hint never
authorizes a mutation. A record from an earlier name or the per-installation scheme is withdrawn only after the shared
folder is in place, preserving it as the user's if it was changed.
Reconciliation resolves to the file Halo then manages, or null when
it manages none (a personal namesake, a customized copy, an unfinished
operation). They never adopt a same-name personal skill. Update and withdrawal require a matching managed record, sole
CLI ownership, the original directory identity and a digest matching Halo's
last write. If verification fails, the manager keeps the skill and drops only
the CLI owner. Install, update and withdrawal record intent in installation
metadata before publishing a folder, replacing instructions or trashing the
verified copy. Recovery reads this intent on the next reconciliation, not by
scanning skills at startup. The active package is a standard global skill, with
no owner metadata in its instructions; its record carries the tool's own name
as `display_name`, and its CLI owner, which keeps it out of the skill library's
list and switches (`apps/skills/DESIGN.md`). Only the tool turns its skill on
and off: a pause set on the skill itself is lifted only after verifying its
files. A copy returned to the user keeps its previous status. An unregistered
legacy folder has no complete baseline to verify, so reconciliation neither
scans for nor removes it.

A tool skill may carry files beside SKILL.md (its delivery bundle's `skill/`).
The digest covers every file but the mark. A guide-only update writes in place
when both guide sizes fit the transitional mark and the new guide fits its final
mark. Otherwise, as for changed attachments, the manager stages the complete
package to check the exact final size before recording intent. It replaces the
verified folder and moves the old folder to
the trash, so the two never mix. `listStaleToolSkills` reads no skill record on
a computer without managed tool skills.
`listManagedToolSkillFolders` returns the folders of active, untouched managed
copies with nothing in flight, for the runtime's skill gate.

Customized managed packages keep their entire current version during
`upgradeSpec`/built-in refresh, with `toVersion` unchanged. Untouched packages take
the complete author package, never a mixture, without changing paused status.
`replaceSkillFromAuthor(appId, authorSpec)` is the explicit whole-package
replacement for a customized managed skill: it validates the same source, retains
paused status, refuses deleted/uninstalled or personal skills, and commits files
and the retained package together while clearing customization. User edits still
use `updateSpec`; skill baselines remain their retained packages, not the
automation-only field-merge original.
Built-in skill seeding honors deletion/customization/unmigrated records and retains
packages no longer shipped rather than erasing their tombstones. A shipped skill
whose name a user skill already holds is left to the user. Manager startup never
touches live skill files; migration belongs to `apps/skills` and is requested-scope only.

### 2.12 Knowledge Base Seeding: Once Per App, Ever

**Decision**: An automation app's knowledge-base bindings (space-bound KBs +
the default KB) are seeded exactly once in its lifetime, gated by the
`knowledge_seeded` column. `moveToSpace` and non-automation app types never
seed. Three paths can perform that one seed: `install()`'s fresh-install
branch, `install()`'s reinstall branch, and `ensureKnowledgeSeeded(appId)`.

**Rationale**: Seeding on every `moveToSpace` would silently swap a user's
curated KB bindings whenever an app moves between spaces; re-seeding on
`reinstall` would re-add bindings the user deliberately removed. The
one-shot flag makes "have we ever seeded this app" explicit and queryable,
instead of inferring it from `appIds.length === 0` (which can't distinguish
"never seeded" from "user unbound everything"). Because every path is gated
by the same flag, "which path ran the seed" carries no meaning — only
whether one already did.

**Why reinstall seeds too**: the startup backfill deliberately skips
uninstalled records (binding them would leave dangling `appIds` on the KB
for an app the user removed), so for a pre-feature app that sat uninstalled
across the upgrade, reinstall is its first moment back in the live
population. Without this the app would run with no knowledge until some
later launch caught it. The flag makes it safe: an app that was already
seeded reinstalls as a no-op.

**Backfill scope**: `knowledge-backfill.ts` (Tier-3 idle task, sibling to
`seed.ts` and `builtin-loader.ts`) covers every live status, not just
`active` — a paused or errored app resumes into a normal run, and filtering
to `active` would strand it.

**Symmetric cleanup on permanent delete**: `deleteApp()` calls
`unbindAppFromAllKBs(appId)` so a hard-deleted app's row disappearing does
not leave dangling `appIds` on any KB. Soft `uninstall()` does not call it —
that transition is reversible and, per the one-shot seed flag above, a
reinstalled app never gets re-seeded, so unbinding there would strand a
reinstalled app without its knowledge bases.

### 2.13 Upgrades Keep the User's Edits (the Author's Original)

**Decision**: an author's new version — a store upgrade (automatic, manual, or
"check for upgrades") or a bundled one — is applied with `upgradeSpec`, never
`updateSpec`. The explicit managed-skill whole-package replacement uses
`replaceSkillFromAuthor` instead. For a digital human it is merged against the **author's
original**: the spec as the author last shipped it, kept in `author_spec_json`,
written at install and replaced at every upgrade (`spec-upgrade.ts`).

- A top-level field still equal to the original was never edited and takes the
  new version (including its removal); any other field keeps the user's value.
- Release fields — `type`, `spec_version`, `version`, `author`, `store` — always
  follow the author.
- Run triggers are compared one by one: an edited trigger stays (whatever the
  author did to it), a deleted one stays deleted, an untouched one takes the new
  version or goes with the author's removal, the author's new ones are added
  and the user's own are kept. A trigger with an `id` is identified by it.
  Id-less triggers — how authors and the AI guides usually write them — are
  anchored on a longest common run of identical triggers (order kept); what
  lies between two anchors is paired in order as the same trigger edited, and
  what is left over there was added or removed. Pairing by position, or across
  the whole list, would let a trigger inserted or removed elsewhere drop the
  author's new one and revive the one the user replaced. The same trigger added
  by both sides is kept once.
- Where the author's stretch between anchors changed length (a trigger added
  or removed there as well as one changed), which one changed is a guess. If
  the user also changed or deleted a trigger in that stretch, the user's list
  is kept as it is and reported as kept, rather than risk losing the author's
  new trigger or running an edited one twice; the user can take the author's
  version from the activity note.
- Nothing is merged inside a field: a prompt is the user's or the author's.

The outcome (`SpecUpgradeOutcome`, shared) names the fields left different from
the author's new version (`kept`) and whether they are known edits. A digital
human the user never edited is upgraded exactly as before, and applying the
same upgrade twice changes nothing.

**Why an original rather than a record of edited fields**: every way to edit a
definition — the settings panel, the YAML editor, an AI changing it, the
frequency API — already ends in `updateSpec`, and none of them has to take part:
a comparison against the original catches an edit wherever it came from. The
original is a comparison basis only; the runtime never reads it, so the spec
remains the one definition (a competing second copy is how a schedule override
once silently outranked the schedule the settings showed — migration 7).

**Who has one**: digital humans with an upgrade source — `store.slug` (store)
or `install_source: 'builtin'` (bundle). Locally created ones are never
upgraded; MCP servers use `updateSpec` on upgrade. Skills use whole-package
replacement unless customization/deletion requires keeping the current version. It is not part of `InstalledApp`: `listApps()`
parses every row, so the row reads name their columns and leave it out, and
only an upgrade reads it (`getAuthorSpec`).

**Installs from before originals were recorded** stay NULL after migration 10 —
copying the current spec would pass the user's edits off as the author's. The
original exists only while its source still serves the installed version, so it
is recorded then: by the store's update check (`recordStoreOriginals`) and by
the built-in loader when the bundled version equals the installed one
(`recordAuthorSpec`, which accepts no other version and never replaces one).
The store check only trusts the source the app was installed from; an install
that recorded none is matched only when a single source lists its slug, since
another source's app under the same slug may be someone else's.

An upgrade that finds no original presumes every difference to be the user's:
nothing is overwritten, the author's new triggers are not added (the user
might have removed them), and the outcome says the kept fields are
undetermined (`editsKnown: false`). From then on the new version is the
original, so the fields kept that time differ from it at every later upgrade
and stay at the user's current version until the user switches them to the
author's version. Nothing records that they were undetermined: the activity
note says only that these fields differ from the author's new version, which
stays true either way, never that the user changed them.

**When the merge is invalid**: fields from two versions can break a rule that
spans fields (a kept `config_schema` lacking a key the author's new trigger
refers to). The upgrade then keeps every differing field — the current spec at
the new version, which is valid — instead of failing, and logs why.

**After an upgrade**: `upgradeSpec` fires `onAppSpecUpgraded(appId, outcome)`
whichever path called it. The runtime reacts there and nowhere else: it
reschedules the app and, when fields were kept, writes the activity note the
user reads (`apps/runtime/DESIGN.md` §2.21). Upgrade paths therefore do not
reschedule on their own.

**Preview and taking the author's version**: `previewUpgradeSpec` runs the
same merge without writing, so the store's update dialog can name what will be
kept before the user agrees. `adoptAuthorVersion(appId, fields)` writes the
original's value of each field through `updateSpec` (removing a field the
original lacks); the field then equals the original and follows the author
again at the next upgrade. Release fields and fields already equal are left
alone. A field depending on one that stays (a trigger's `config_key` on a kept
`config_schema`) fails validation, and the error reaches the user.

---

## 3. SQLite Schema

```sql
CREATE TABLE installed_apps (
  id TEXT PRIMARY KEY,                    -- UUID
  spec_id TEXT NOT NULL,                  -- App spec identifier
  space_id TEXT,                          -- Space this app belongs to (NULL = global MCP/skill)
  spec_json TEXT NOT NULL,                -- Full AppSpec as JSON
  status TEXT NOT NULL DEFAULT 'active',  -- active|paused|error|needs_login|waiting_user|uninstalled
  pending_escalation_id TEXT,             -- Opaque ID (no FK, managed by runtime)
  user_config_json TEXT DEFAULT '{}',     -- User config values
  user_overrides_json TEXT DEFAULT '{}',  -- User overrides (notification level, model, memory)
  permissions_json TEXT DEFAULT '{"granted":[],"denied":[]}',
  installed_at INTEGER NOT NULL,
  last_run_at INTEGER,
  last_run_outcome TEXT,                  -- 'useful'|'noop'|'error'|'skipped'|null
  error_message TEXT,
  uninstalled_at INTEGER,                 -- soft-delete time
  upgrade_strategy TEXT NOT NULL DEFAULT 'auto', -- auto|notify|manual
  ignored_versions TEXT NOT NULL DEFAULT '[]',   -- versions the user chose to skip
  knowledge_seeded INTEGER NOT NULL DEFAULT 0, -- 1 once install() has seeded KB bindings (see 2.12)
  data_path TEXT,                         -- legacy root awaiting relocation (see 2.8)
  author_spec_json TEXT                   -- the author's original, NULL when none is recorded (see 2.13)
);
-- Resources enforce spec/scope uniqueness; relocated digital humans retain
-- independent UUIDs even when their authored spec names match.
CREATE INDEX idx_installed_apps_space ON installed_apps(space_id);
CREATE INDEX idx_installed_apps_status ON installed_apps(status);
CREATE INDEX idx_apps_directory ON installed_apps(json_extract(spec_json, '$.type'), installed_at DESC, id ASC);
```

---

## 4. File Structure

```
src/main/apps/manager/
  index.ts            -- initAppManager(), shutdownAppManager(), re-exports
  types.ts            -- InstalledApp, AppManagerService, AppStatus, isBuiltinApp helper
  migrations.ts       -- Migration[] for the installed_apps table
  store.ts            -- SQLite CRUD operations (AppManagerStore class)
  service.ts          -- AppManagerService implementation (state machine, builtin guard)
  spec-upgrade.ts     -- Merging an author's new version over the user's edits (pure; see 2.13)
  errors.ts           -- Custom error types (incl. BuiltinAppProtectedError)
  data-relocation.ts  -- Journalled app-data merge, rollback and interrupted-operation recovery
  skill-lifecycle.ts  -- File-authoritative skill installation, edits, moves and trash
  skill-sync.ts       -- Conservative legacy compatibility; no startup relocation
  seed.ts             -- One-shot "Halo 助手" placeholder when no apps exist
  builtin-loader.ts   -- Built-in (bundled) digital human loader; runs as Tier-3 idle task
  builtin-skills.ts   -- Repo-authored global skills seeder; Tier-3 idle task
  bundle-seed-stamp.ts -- Which bundle each seeder last applied in full (skip when unchanged)
  knowledge-backfill.ts -- One-shot KB seed for apps predating knowledge_seeded; Tier-3 idle task
```

---

## 5. Interface Contract (what runtime depends on)

```typescript
interface AppManagerService {
  install(spaceId: string, spec: AppSpec, userConfig?: Record<string, unknown>): Promise<string>
  uninstall(appId: string, options?: { purge?: boolean }): Promise<void>
  pause(appId: string): void
  resume(appId: string): void
  updateConfig(appId: string, config: Record<string, unknown>): void
  importMcpConnection(spaceId: string | null, spec: McpSpec, userConfig: Record<string, unknown>): Promise<string>
  updateFrequency(appId: string, subscriptionId: string, frequency: string): void
  updateSpec(appId: string, specPatch: Record<string, unknown>): void          // user and AI edits
  upgradeSpec(appId: string, authorSpec: AppSpec): SpecUpgradeOutcome          // author's new version (2.13)
  previewUpgradeSpec(appId: string, authorSpec: AppSpec): SpecUpgradeOutcome   // same merge, nothing written
  adoptAuthorVersion(appId: string, fields: readonly string[]): string[]       // fields back to the original
  getAuthorSpec(appId: string): AppSpec | null
  recordAuthorSpec(appId: string, authorSpec: AppSpec): boolean                // original for an earlier install
  listStoreInstallsWithoutAuthorSpec(): string[]
  onAppSpecUpgraded(handler: SpecUpgradedHandler): Unsubscribe                 // after every upgradeSpec
  onAppRenamed(handler: AppRenamedHandler): Unsubscribe                       // spec name changed (updateSpec / upgradeSpec)
  updateStatus(appId: string, status: AppStatus, extra?: { errorMessage?: string; pendingEscalationId?: string }): void
  updateLastRun(appId: string, outcome: RunOutcome, errorMessage?: string): void
  getApp(appId: string): InstalledApp | null
  listApps(filter?: AppListFilter): InstalledApp[]
  listPersonIdsByStatus(statuses: readonly AppStatus[]): string[]
  ensureKnowledgeSeeded(appId: string): void
  getAppWorkDir(appId: string): string
  clearAppMemory(appId: string): number
  grantPermission(appId: string, permission: string): void
  revokePermission(appId: string, permission: string): void
  onAppStatusChange(handler: StatusChangeHandler): Unsubscribe
}
```

`listPersonIdsByStatus` answers set membership without deserializing specs —
`listApps` parses every installed spec, which is the wrong price for a question
about one column. The people directory uses it to decide, before it paginates,
who is stopped.

## Capability inventory and shared-resource impact

`getCapabilityInventory(manager)` is a read-only public projection of installed
skills and MCP connection instances. It exposes installation IDs, scope and
human consumers, never credentials or transcripts. MCP consumers include disabled
declarations so removing a connection does not erase its dependency record.
Workspace MCP installations override global installations with the same spec ID;
active workspace skills override global ones, matching Halo SDK's project-first
lookup (see `apps/skill-discovery`). Skill counts describe
installed-resource scope, not proof that an agent used a skill. Disk-authored
skills remain owned by skill discovery and are labelled separately in the UI.

The capability library and shared mutation dialogs consume this projection.
Creation dialogs keep their originating person and workspace rather than using a
previously selected global UI workspace. Store installation reuses the store
installer with a locked contextual scope. A successful install ID survives a
failed binding attempt within the form, so retry does not create another resource.
Shared edits, disables, scope changes and removal show consumers before applying;
per-person MCP switches only change that person's dependency declaration.

Renderer capability drafts are volatile and keyed by origin and scope. Skill
content survives closing a creation form. MCP draft caching excludes raw JSON,
commands, arguments, environment variables and headers because they can contain
credentials; only name, transport and scope are retained after leaving the form.
The form states this limitation before closing. In-place failures retain the full
form without persisting credentials in a generic draft store.

The capability inventory distinguishes inherited chat access from independent-task
MCP declarations. Shared edits include undeclared chat consumers in their impact.
`getPersonConnectionAccess` exposes only installation/configuration booleans and
instance references; health is explicitly `not_checked`. Team and guest permission
policies further constrain this scope eligibility and remain runtime-owned.

Digital-human directory reads use explicit lightweight records projected by SQL,
never truncated InstalledApp objects. The public paginated query accepts bounded
limits, stable installed-time/id ordering and ID filters provided by runtime for
membership and pending work. Full app retrieval remains unchanged for detail,
team and store consumers. Prompts and connection configuration do not enter the
summary contract. Runtime owns cross-module directory orchestration and grouped
state projection; transport only forwards that public query.
