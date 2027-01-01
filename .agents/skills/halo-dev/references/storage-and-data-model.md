# Storage and data model decisions

Read before designing or reviewing a change to how Halo persists data
([LAWS.md, L5](../LAWS.md)). Investigate and propose first. **Discuss the
recommendation with the human project owner and obtain explicit approval before
implementing it.** Use §8 for the decision and §9 for evidence.

## 1. Start with the product

Local-first means the user's Halo instance, not one browser profile. The main
process, including in server mode, is authoritative for business data. Desktop,
web, mobile and future native clients must be able to reconstruct the same
work through supported APIs, within their permissions. This is not a promise to
replicate private data between independent installations or team members.

Ask before choosing a format:

1. If we replaced the entire frontend tomorrow, which results must survive?
2. What should someone see from a second device connected to the same Halo?
3. Would a fourth conversation source require redesigning the database? Why?
4. At 100,000 records, what does opening the first screen actually read or write?
5. If this format had already shipped, how would we evolve it without losing work?

## 2. Identify the authority

| What the person did | Who owns the result? |
|---|---|
| Created a conversation, installed a digital human, ran a task | The main-process domain that manages its lifecycle |
| Named a category, filed a conversation, pinned or hid an item | The host stores how the user organized their work, independently of the view |
| Read a result or answered a question | The relevant domain on the host; reading is not answering |
| Resized a pane or collapsed a group | May differ by device; selection and hover usually need no persistence |
| Loaded a page of results | A cache may live on either side if losing it changes no user decision |

State what rebuilds a cache and when it becomes stale. If clearing it loses the
only record of a user's action, it is not a cache. A missing backend field, a
similar client-only implementation or a passing local test is not a reason to
make work device-specific.

## 3. Find the existing owner

Trace a comparable action from every relevant entry point through the write,
read after restart and deletion. Read the owner's design and actual code before
extending it. Use public contracts across modules; the paths below are for
investigation, not permission to import internals.

**Files.** Paths below are relative to `src/main/`. Resolve the instance root
with `getHaloDir()` in `foundation/config.service.ts` (product, development and
`HALO_DATA_DIR` can differ). Never hardcode a home directory.

- `services/space.service.ts`: `spaces-index.json`, space registration and
  `.halo/meta.json`. The space data path and the user's project `workingDir`
  may differ. Respect temporary and legacy layouts; a project move is not a
  request to move Halo's records.
- `services/conversation.service.ts`: ordinary conversation JSON, separate
  thoughts and a lightweight listing index. `apps/runtime/session-store.ts`:
  digital-human run transcripts in JSONL. A shared UI does not imply a shared
  transcript format.
- `platform/memory/paths.ts`: use `resolveMemoryLayout` for the owning scope's
  Markdown, topics, archives and snapshots. Do not reconstruct app paths or
  infer which scopes are active from the path helper alone.

**SQLite.** [platform/store](../../../../src/main/platform/store/DESIGN.md)
provides the shared `halo.db` connection, transactions and namespaced migrations.
Business modules own their schemas and rules. Find current consumers by searching
`src/main/` for `runMigrations(`. Read the owning module's `DESIGN.md` where
available and its migration source, not a copied list of columns.

| Data | Owner / migration source under `src/main/` | Namespace |
|---|---|---|
| Schedules and run logs | `platform/scheduler/store.ts` | `scheduler` |
| Installed apps, placement and grants | `apps/manager/migrations.ts` | `app_manager` |
| Automation runs, activity and escalations | `apps/runtime/migrations.ts` | `app_runtime` |
| Teams, membership and work history | `apps/team/migrations.ts` | `app_team` |
| Cross-machine office state and feeds | `apps/federation/migrations.ts` | `app_federation` |
| Conversation task-panel state | `platform/task-state/migrations.ts` | `task_state` |
| Rebuildable app-store registry cache | `store/store-cache.schema.ts` | `store-cache` |

## 4. Choose by access pattern

Prefer the existing owner and format when they meet the need. Explain what a
new store buys over extending that contract.

- **SQLite:** indexed relationships, partial updates and atomic batches. Reuse
  `platform/store`; do not open another connection or database for a screen.
- **JSON:** bounded records normally read and replaced together. A single
  growing map rewritten for each edit makes unrelated writes collide.
- **JSONL:** append-oriented histories. Plan bounded reads, recovery after an
  interrupted append and any index needed to page backwards.
- **Markdown:** documents people or agents read and edit directly. If an AI
  needs structured data, consider a scoped API instead of copying it into a file.
- **Client storage:** device presentation or disposable caches. Validate the
  scope and cost even for a new preference. Use existing credential facilities
  for secrets, never a preference store.

## 5. Model ownership and identity

Separate the instance, authenticated identity, space, device and referenced
object. Use only dimensions that change the meaning of the fact. Derive trusted
identity on the host; a client-supplied owner, display name, token or device ID
is not a stable user identity. A shared remote credential is not a new account.
Do not silently change owners while identity is unresolved.

For example, a category can be personal and space-specific while the same
team task's read progress follows the person across spaces. Reference the
stable source and object IDs, not a list position, mutable title or UI key.
Validate membership and access on the host. A reference does not grant access.

For conversation features, compare ordinary conversations, digital humans
and team tasks before adding source-specific storage. Share a contract when
semantics match, not necessarily a table. [Task-panel reminders](../../../../src/main/platform/task-state/DESIGN.md)
can expire after reading; that row cannot be the only record of long-lived read
progress. Do not add speculative fields for hypothetical future features.

## 6. Design the lifecycle and upgrade

- Name the creator, writer and cleanup owner. Cover rename, move, temporary
  removal, restore and permanent deletion. Removing a category should remove
  links, not transcripts. Missing from one page is not proof of deletion.
- Distinguish shipped data from prototypes. State what would be lost. A decision
  not to import old values does not waive schema migration. Make imports safe
  to retry; a late client must not revive a pin the user already removed.
- Append a versioned migration in the owning namespace; keep applied SQL
  immutable. Check other modules' foreign keys before rebuilding a table and
  follow the store's referenced-table rebuild procedure. A database transaction
  cannot roll back a file move: specify recovery if either side fails.
- Cover skipped versions, interruption and an older build reopening upgraded
  data. Respect `SchemaAheadError`; never reset the version to force a downgrade.
  Pre-migration snapshots are best effort, not a guaranteed rollback. Explain
  how the user recovers if no snapshot exists.

## 7. Bound work and keep clients consistent

Read [performance and scale](performance-and-scale.md) for hot paths and caches.
SQLite runs synchronously in main. Budget first use, upgrade and steady state
separately. Check the unused case. Prefer bounded, indexed batches over startup
scans, per-row IPC or replaying all history for a badge.

Use one domain service behind IPC and HTTP with renderer-safe contracts under
`src/shared/` (for apps, see `apps/spec-types.ts` and `apps/app-types.ts`).
Send the intended change, not a stale whole-screen snapshot.
Define conflicts for concurrent edits, retries and undo. Commit related writes
together, then notify only affected clients via IPC/WebSocket. On reconnect,
reconcile missed changes. Reject stale results after account or host switches.
Do not report success on a failed write or silently fork into client storage.

## 8. Get one informed decision

The gate covers new or changed tables, fields, keys, indexes, file formats,
paths, ownership, isolation, retention, migration, cleanup, recovery and
underlying read/write strategies, including storage optimizations. It also
covers adding persistence through `localStorage`, IndexedDB or a UI framework.
The trigger is the decision, not the directory or the size of the diff.

Present one recommendation in the owner's language:

- **Outcome:** what users gain or could lose, and how the closest existing
  feature works. Why reuse it or diverge?
- **Design:** owner, scope, structure, constraints, client behavior and what
  would change for another source or a native client.
- **Trade-off:** upgrade and recovery, performance evidence or uncertainty,
  the cheaper alternative and the choice you recommend.

A feature request, precedent, AI review or green test does not approve the
storage design. If approval is missing, stop at the proposal. Reuse explicit
approval within scope; return only for material changes. Normal calls to an
unchanged, approved interface need no separate storage approval.

## 9. Review and acceptance

Check the resulting diff against the approved decision, including indirect
writes and renderer persistence. Flag missing approval as **needs owner
decision** and withhold approval. Verify the outcomes the change affects:

- Test fresh and upgraded stores, repeat migration, failed writes, recovery,
  deletion and isolation with disposable data. Check the old data, not just
  the schema version.
- For shared state, write on desktop and observe in an independent HTTP client,
  then reverse the direction. Check reconnect, restart, cleared client storage
  and concurrent edits. Two tabs sharing storage do not establish parity.
- Follow [acceptance-testing](../../acceptance-testing/SKILL.md) for user-visible
  changes. Distinguish approved expectations, automated coverage and actual
  evidence. Report any untested client or upgrade path explicitly.
