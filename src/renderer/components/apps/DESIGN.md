# Digital human and capability presentation

`AppsPage` owns navigation between the people directory, an installed person's
work/teams/settings, the existing team workbench, the capability walls (skills,
MCP, command-line tools), and marketplace. Resource installation and the marketplace retain their
existing entry points. A system coordinator is hidden only when the team summary
explicitly identifies it; being a leader or having “Lead” in a name is not
sufficient.

Conversations with a digital human are not a surface here: they live on the main
conversation board with every other conversation of the workspace, and a person's
action row only links there. `conversation-navigation` owns that jump — reopening
the person's most recent desktop conversation, or starting one — so every entry
point (person card, directory, resource rail, bot session fork) shares it.

What other people and systems hold with a person is read-only, on its IM / Remote
tab (`AppSessionsView`): a group per bound bot, and one for its remote calls —
sessions a backend opened through the HTTP API (registry `source: 'http'`), read
from the shared registry feed and drawn newest first, a page at a time. Remote
calls stay off the main board and the @ conversation candidates: a backend can
open hundreds of them, and they are neither pushable nor reachable from other
conversations (`apps/runtime/conversation-source.ts`). `ImChatView` reads and
stops one by its key, the form the remote transport accepts for it, and offers no
clear: its context belongs to the backend calling it.

Capability surfaces are two-level: a wall is the first level and one card opens a
detail behind a back link, with the existing searchable, resizable/foldable
`DetailSwitcher` beside it on desktop. Skill rows use the same scoped inventory
as the wall; opening a detail never scans every workspace for the switcher.
The switcher's explicit paging and search keep large libraries bounded. Skills use the shared `skills` inventory,
not installed-app records: one selected workspace plus global files, paged and
searched together. `useSkillInventory` discards obsolete responses without polling
or scanning other workspaces. Cards retain the existing scope badge, quick enable
control, resource menu and version/update row, grouped by source. One command may
have several file sources, but paths, copy counts and engine compatibility tables
are not everyday library content. Details retain the author/version/scope header,
Use action and rendered instruction/editor hierarchy. Alternate sources appear
only under Other versions. `useSkillActions` owns the shared card/detail mutations
and their concise scope/fallback/Trash confirmations; saves carry the read revision.
Backend diagnostics stay in logs, while an affected skill offers a localized,
actionable error rather than exposing filesystem exceptions. Legacy removed
content has a recovery entry only when present. Digital-human settings retain
inline instruction previews and load content only after expansion. Copies between
workspaces are independent, not a per-person binding.
The settings tab groups its
sections behind `AppSettingsNav`, whose entries double as a status board (dirty
edits, empty required config, trigger interval) — a group id is the anchor a deep
link (`openAppConfigAt`) scrolls to. `RunsSummaryBand` at the top of
`ActivityThread` is the only run-history summary; the thread itself remains the
full record. The band and timeline share one paged run query. Successful runs
without an activity entry appear inline as execution facts, never as reports or
notifications. A cleared transcript keeps its row without a link.

`PeopleDirectory` renders server-filtered bounded pages from `appListPeople`.
Removed people are a collapsed section below the pages, fetched in pages of their
own (`removed: true`) only once opened; `removedTotal` is counted with the same
search, team and workspace filters so the section's count matches its list. The
"Handle all" entry into the requests inbox sits in the filter row and is shown
whenever `attentionTotal` (directory-wide) is non-zero — not inside the page's
"Needs you" group, since the people waiting may be on another page.
The directory projection contains no prompts, credentials, or full installed specs.
`people-directory.store` rejects out-of-order search responses; opening a person
hydrates only that full record with `appGet`. Team and capability consumers retain
their full inventory loading when entering those surfaces. It must not fetch every person's history. `people-view.store`
contains presentation preferences, recent navigation, per-surface scroll position,
and per-question drafts; drafts remain in memory and are not persisted with the
non-sensitive directory preferences. Runtime records stay in `apps.store` and are
authoritative backend projections. Pure source/visibility/record merge rules live
in `renderer/utils/people-model` and are shared by these projections.

"Needs you" has one definition, `needsAttention` in `shared/apps/app-types`: an
unanswered question, or a person the runtime stopped and only the owner can
restart (`AutomationAppState.blocked`). The directory grouping, the card's
status line, the server's `attention` query option and the person's own list
all ask it, so a
card cannot be listed as needing the owner for a reason its page does not show.
A stop is an item in that list carrying its own way out (`BlockedCard`, resume),
never a badge on its own — the split is what produced a red status line above an
empty request list. The card's status line is ordered strongest-claim-first:
stopping turns automatic tasks off, so a stopped person would otherwise be
indistinguishable from one the owner paused.

`ActivityThread` reads pending decisions separately from paginated history so an
old unresolved request is not lost beyond the first history page. Automatic intake,
actual execution, and pending decisions are separate facts. The renderer does not
turn a pending team question into a global paused or waiting lifecycle. Answering
uses the server's canonical record; it does not invent a local success timestamp.
Continuation state is shown separately and retry continues the saved answer.
Task closure and expiry are never rendered as the owner's answer. Legacy closure
records carry unverified attribution and preserve their original text. Drafts are cleared only after successful reception, and
remain copyable when another surface has already resolved the same request.

`ActivitySource` trusts recorded source and legacy structured team context. Missing
source remains unknown. Team navigation carries the team, user-visible task,
member, and decision/activity anchor; internal subtask IDs are not task routes.
`TeamView` consumes that intent and preserves a return destination. Member profiles
are opened only for locally owned installed digital humans; remote members keep
the workbench's existing read-only boundary. Existing team conversation drafts and
scroll positions survive the profile round trip.

An author's upgrade that kept fields at the user's version leaves a note
(`content.upgrade`, source `upgrade`) that `UpgradeNote` draws instead of the
summary: the kept fields by name (`spec-field-label.ts`, shared with the
store's update dialog), the author's version of each loaded only when asked,
and switching one or all of them to it. It never says the user changed them —
after an upgrade with no earlier author's version, that is not known.

A run in progress shows when it started and how long it has been going
(`RunningSince`, from `AutomationAppState.runningAtMs`, ticking only while the
card is shown) and, for a person with schedules, that scheduled times coming due
meanwhile are skipped. When the run ends, its latest entry says how many were
(`content.skippedSchedules`) — one line, not an entry per skipped time.

Only a person's newest 200 runs keep their process. `SessionDetailView` shows an
older run's as cleared under the retention rule (`RUN_PROCESS_CLEARED`), with no
Continue and no reply box; its timeline entry stays and no longer offers
Continue either.

A run that did not start because a declared connection is unusable
(`content.missingConnections`) is drawn by `MissingConnectionsNote`: each
connection with why (not installed, turned off, waiting for sign-in, failing)
and a button to Tools & Resources, instead of the English summary and a
"View process" with nothing behind it.

`ActivityEntryCard` labels `content.tokenUsage` as an entry summary, never the
whole run, and does not query the ledger per row. `SessionDetailView` reads the
selected run's usage across executions from the local ledger, independently of
activity pagination. Both open `UsageActivityDetail` for that run on demand.
If no ledger record exists, an available entry summary stays labelled and is
never added to measured usage.

Desktop and HTTP clients use the same APIs. Layout is mobile-first; long source
names, selected answers, loading failures and unavailable teams remain readable
without hover. Errors are explicit and retain the last useful records and drafts.
No view claims that a connection failure, missing event or absent team implies a
closed request or a stalled execution.

Command-line tools follow the same two levels: `CliToolsWall` cards (name,
commands, what the AI uses the tool for, source, version, a quick on/off and,
for a tool the user brought, delete) open `CliToolDetail` beside
`CliToolDetailSwitcher`. The wall, the detail and the switcher share one
management overview (`stores/cli-tools.store`), so opening a tool reads only
its guide. The overview and the store's catalog belong to the device shown: a
phone or remote client switching computers drops them, their reads in flight
and the tool picked in the store, and ignores what the previous computer still
answers. The library manages whole tools, never individual versions. A tool
shipped with Halo or delivered by the administrator reads as "Built-in" and
can be disabled but not removed. Older mixed installations show the active import as imported. Their detail alone offers to restore the built-in copy, confirming the number of personal copies removed and the destination version without offering a version picker. A registered program shows its path and
can be re-confirmed after a change; removing it leaves the file untouched.
The store offers an initial install in `StoreCliToolDetail`; after that, the
catalog controls upgrades and rollbacks. Both views show the installed copy,
not an invitation to switch to a different one.

An MCP connection's detail card exposes Halo SDK tool loading and a capability
description through `McpContextSettings`, independently of connection health or
an active conversation. It uses the existing shared-resource impact dialog and
override API; unchanged fields are omitted from the patch. Failed saves retain
the draft. Loading choices do not grant tools, and the card explains that older
conversations retain their original context and other engines keep their own
loading behavior.

`PeopleInbox` reads a bounded aggregate pending query, including team coordinators
that are intentionally absent from the people directory. Stopped people ride the
same response, unpaginated — one row each, held until the owner acts — and are
counted in its total, because the inbox answers "what needs me", not "what asked
me a question". It also refreshes on status changes: a person stopping or being
resumed writes no activity entry. Pending cursors use
ascending `(ts,id)`; history uses descending `(ts,id)`. Canonical activity events
update existing records across surfaces. Notification links first resolve the
record when possible, then navigate to its source and exact activity anchor.
Source snapshots retain historical team and task titles when a target is gone.

`PersonTeamWork` queries only the currently open person's memberships, six teams
at a time and at most three requests concurrently. It projects roster busy labels
and epoch IDs supplied by the team service, never infers a person's activity from
the team's total task count. Shadow activity is labelled last synced; unreachable
or failed queries remain unknown. Subscriptions and query-result application stop
when leaving the activity view.

The home Studio card uses a separate lightweight three-per-category summary. It
must not prepopulate the full installed-app cache before the directory opens.
`refreshApp` hydrates or updates a full selected record; list-change events refresh
the full inventory only after a consumer has actually requested that inventory.
The global request inbox receives page-local display names with its entries, so
opening it does not require loading every person's complete specification.

The extensions lists share one tagging ability (`components/tags/`, rules in
`shared/apps/app-tags`). A tag is the user's own label stored on the install
(`userOverrides.tags`) — never in the spec, an export or the store. Each list
has its own vocabulary: the directory reads it through its own call
(`appListTags`, one grouped SQL query, fetched on open and after a tag change —
not per page) and filters/searches tags server-side; a wall that already holds
its apps counts them itself. Letter case is folded for ASCII only, everywhere,
matching SQLite's lower(). Rename and delete act on one list in one transaction
(`appRenameTag`). The tag row appears only once a tag exists. Tags stay with a
removed item and come back if it is reinstalled; deleting it for good drops them.
