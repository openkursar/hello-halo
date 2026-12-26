# Chat store — one page over two conversation stores

`ChatView` is the only chat page. A conversation on it lives in one of two
places, and the page must not know which:

| | space conversation | digital-human conversation |
|---|---|---|
| stored by | `conversation.service` (JSON + thoughts file) | the digital human's run JSONL (`apps/runtime/session-store`) |
| id | uuid | `app-chat:{appId}` (default session) or `app-chat:{appId}:local:direct:{uuid}` |
| read | whole, thoughts loaded on demand | newest page, older pages and thoughts on demand (`shared/types/transcript`) |
| sent through | `api.sendMessage` | `api.appChatSend` |

What differs is exactly a set of verbs, and they live behind one interface.

Engine identity is per conversation. `useConversationEngineId` reads live
`sessionInitInfo.engineId`, then the persisted native-session binding, then an
explicit preference. `engine.store` caches at most four capability descriptors;
its default descriptor is only for an unbound new conversation. An idle
composer follows an explicit next-engine preference, while a running composer
and the goal editor use the actual session's capabilities. A default-engine
change does not alter those flags on existing conversations.

The model menu's Advanced section changes a space conversation's
`engineOverride`. It confirms the handoff before saving, shows the engine still
running separately, and can cancel a pending handoff by choosing that engine.
Clearing an override retains an existing binding. The backend validates and
performs the handoff; the renderer never rewrites native session identity.

## Backends (`backend/`)

`backendFor(conversationId)` is the only place an id is turned into a decision
about where a conversation lives. Store actions (`sendMessage`, `stopGeneration`,
`injectMessage`, `loadMessageThoughts`, `clearConversation`, the turn-complete
handler, ...) resolve a backend and speak `ChatBackend`
(`open / refresh / send / stop / inject / settleTurn / loadThoughts /
loadEarlier / loadThrough / clear?`). Do not read `isAppChatKey`/prefixes
anywhere else in the store; use `conversationKind` / `digitalHumanAppId`
(`backend/kind.ts`, backed by `shared/apps/im-keys`).

Three kinds, three backends:

- `space` — `backend/space.ts`: behavior the store always had, gathered.
- `digital-human` — `backend/digital-human.ts`: the default and local sessions the
  user opens on the board. Enter `conversationCache` under their `app-chat:` key.
- `virtual` — `backend/virtual.ts`: every other `app-chat:` key (IM, HTTP, team
  member). Only their live turn is tracked here; the transcript belongs to the
  view that shows it (`ImChatView`, team chat). `settleTurn` retires the streamed
  state, plus `loadThoughts` for a local team member's reply (the changes view
  reads the process from the member's own transcript). Nothing opens them through the store, so a view that
  shows one picks up a turn already running with `recoverRunningTurn` — a read
  made only while the store holds the session as running.

Adding a conversation store means adding a backend, not a branch in a slice.

Outside `stores/`, import only from `chat.store` (it re-exports the selectors,
`conversationKind`, `digitalHumanAppId` and the `ChatState` type); `chat/*` files
are the store's internals.

`isLoadingConversation` belongs to the space backend. `ChatView` shows any
conversation on screen as loading while it is neither cached nor failed; a second
writer of the shared flag ended one backend's load while the other's was still
running.

## The conversation on screen

The homepage also selects native team tasks through `selectedTeamChat`, independently
of a member's transcript. `SpacePage` hosts the team module's task room rather than
opening its virtual session through `ChatView`. Team selection clears personal
selection; selecting a regular or personal conversation clears team selection.
The active session is the selected team's member session, or null before a member
and task exist, never the hidden regular conversation. Team records remain owned
by the team view; this adds no transcript backend or execution routing.

For regular and personal conversations, a space has two pointers: `currentConversationId` (the regular conversation last
opened — kept while a digital human is selected, so switching back lands there)
and `selectedAppChat`. `selectActiveConversationId` (`active.ts`) is what the page
shows. Anything that answers "which conversation is the user looking at" — the
composer, header model, header title, touched files, search scope — reads it. Reading
`currentConversationId` directly answers for the hidden conversation. The header
model control follows the same rule (`useActiveModelTarget`): a digital human's
model is read from its settings and edited there; the control never writes a
conversation while one is on screen.

The mounted `ChatView` reports `visibleConversationId` through
`setVisibleConversation`, clearing it on unmount or when the mobile canvas covers
it. A selected id alone does not mean the user is viewing it. Completion tracking
and foreground reads share `selectViewedConversationId`: the reported id must
match the active selection, and the document must be visible and focused.
Mounting, switching conversation and foregrounding read only that conversation's
unseen completion; plain errors remain pending until explicitly opened. A space
conversation missing from its space's freshly read list is not tracked: it is an
ephemeral one backing another view (the knowledge base chat) or already deleted.

## Turn lifecycle (digital human)

1. `send`: session turn state and the optimistic bubble (`pending-*` id,
   `clientKey`) land in **one** `set`. A refusal withdraws the bubble and resolves
   `false` so the composer hands the draft back.
2. `agent:*` events stream into `sessions` exactly as for a space conversation.
3. `agent:complete` → `settleTurn`: read the newest page, `reconcileTranscript`
   it into the cached conversation and end the streamed turn **in the same
   `set`** — the reply never disappears and reappears. `turnId` (captured before
   the read) guards against a turn that started meanwhile.
4. While a turn is in flight the reader already lists its partial reply, which the
   streaming section is drawing; `withPage` holds back trailing replies not yet
   shown until the turn settles, or the same text would appear twice.

`reconcileTranscript` keeps unchanged rows as the same objects, gives a persisted
message the `clientKey` of the pending bubble it answers (React row identity,
`utils/message-row-key`), keeps thoughts already loaded, and keeps older pages the
reader paged in. Row keys, not ids or indexes, key `MessageList` rows — a prepended
page must not rebuild the rows below it (`transcript/useHistoryWindow` follows the
rows it was showing when the list grows at the front).

## Which conversations stream in full

Main sends every agent event only for conversations a client retains
(`api.retainConversationDetail`, rule in `shared/agent-event-visibility`); all
others arrive as status events (turn start, complete, error, question, goal).
`detail-retention.ts` owns the store's side:

- Every view rendering a session's live detail retains its conversation with
  `hooks/useConversationDetail` (`ChatView`, `ImChatView`, team chat).
- A turn sent from this window (`sendMessage`, `continueAfterInterrupt`) is held
  until `agent:complete` has settled it (unless a newer turn started meanwhile),
  `agent:error`, or a refused send — the reply keeps streaming while the user
  looks elsewhere.
- Detail handlers ignore a conversation that is neither retained nor already in
  `sessions`, so background digital humans and team members never grow state
  here.

Opening a conversation whose turn another client or an autonomous trigger
started shows its text from the moment it was retained; the settled transcript
replaces it when the turn completes.

## Cache, recovery, reset

- `conversationCache` is bounded by count (`CONVERSATION_CACHE_SIZE`) and by
  estimated heap (`CONVERSATION_CACHE_BYTES`: text, inline images, inline
  thoughts), oldest-cached-first via `backend/cache.ts`. Thoughts read on demand
  stay in their message but share one budget (`LOADED_THOUGHTS_BYTES`,
  `cacheLoadedThoughts`); past it the oldest are set back to not-loaded, never
  the one just opened. Under critical memory pressure (`api.onMemoryPressure`,
  wired in `App.tsx`) `shedBackgroundDetail` keeps only the pinned conversations
  below, with on-demand thoughts and finished-turn steps only for the one on
  screen. The cache never evicts the conversation on screen, either
  pointer of the current space, any space's selected digital human, or one with a
  generating session. Whatever conversation is on screen but uncached anyway —
  evicted, or landed on by a path that only moved a pointer (the next
  conversation after a delete, the regular conversation behind a digital human)
  — `ChatView` reads in (`openConversation`) and shows as loading until it lands.
  Both backends deduplicate concurrent reads of one conversation, and a failed
  read is recorded in `conversationLoadErrors` (shown with a retry), never
  retried in a loop.
- A digital-human turn that ends while its conversation is not cached is not read
  (nothing shows it); one whose history was cleared after the read is not merged.
- Opening a cached conversation shows it at once and merges a background re-read;
  `open` also recovers a turn already running (thoughts, pending question, retry).
  A space conversation's open warms its engine session only if still selected
  after loading and still on screen after the dwell time;
  a view that only reports on a conversation it does not show (the changes
  view's review card, `hooks/useReviewProgress`) opens with `{ warm: false }`.
- Reconnect (`useWsRecovery` in `ChatView`) and foreground resume in `App.tsx`
  share a session check. A new host turn, even without thoughts, replaces the
  old input target. A result from an earlier connection or turn cannot do so.
  A resume during an unacknowledged local send defers that check until the
  request settles, and only if the start event is still missing. Dispatched
  work awaiting engine startup is not complete. No message is replayed.
  Finished conversations settle through `handleAgentComplete`; a digital-human
  id resolves its space from the cached conversation.
- `resetSpace` drops the space's cached digital-human conversations too;
  `forgetConversation` drops one conversation's every trace (cache, session, init
  info, draft, selection).

## Turn lifecycle (space)

Both backends merge reads through `reconcileTranscript`. A space send shows a
`pending-*` bubble (`createPendingUserMessage`); `settleTurn` re-reads from the
last message the user sent (`rereadAnchor`: everything earlier belongs to
finished turns and no longer changes) with `getConversation(…, { fromMessageId })`,
joins the cut read onto the held messages (`joinFromAnchor`; a cut point no
longer held means the conversation changed, and it is read whole), and
reconciles — unchanged rows keep their objects and loaded thoughts, the bubble's
row passes to its persisted twin, and a bubble of a turn sent meanwhile stays.
`refresh` reconciles too, keeping unconfirmed bubbles while a turn runs. Opening a
running space conversation catches missed input events by reading from its latest
held permanent message, not by refreshing every background turn. Records announced
while that read was in flight survive an older response and reconcile by their
existing IDs. An idle cached open does not add a transcript read. If the page
becomes visible after an opener was recorded but before its turn starts, the
turn-start signal reuses the same deduplicated open with warming disabled; only
a retained space conversation is caught up, never background conversations.

## Naming

`stores/chat/backend/` is the chat page's data driver (open, send, stop, inject,
continue, clear). It is named apart from the main-process `ConversationSource`
in `services/conversation-interop` (the cross-conversation directory) on
purpose: the two answer different questions and must not be read as one.

## Not here

Space-conversation storage, the transcript reader (`shared/transcript`,
`apps/runtime/session-store`), and the scroll primitives
(`components/chat/transcript/DESIGN.md`).


## Inputs arriving during work

Only a host-confirmed missed turn (`NO_ACTIVE_TURN` for space chat) permits a
normal-send fallback. Stop, a successor turn or a destination change vetoes it.
Until the host starts a space reply, the composer keeps any new input in place.
A confirmed start from an older host can omit the turn identity; otherwise an
addition and its fallback both echo it. A refused fallback withdraws its own
pending row without ending a successor turn.
A lost acknowledgement returns the draft with a warning, never an automatic replay.
While the next draft is being written or its ordinary send is unresolved, its
predecessor stays separate in the bounded, in-memory returned-input store until
manually restored in the original chat.
A separately installed mobile client sends live
images only when its authenticated host advertises `liveImages`; older hosts
could accept the text alone and report success.

`agent:input-arrived` is a detail-only batch of original `TranscriptMessage`
records, with `live` distinguishing a current-turn addition from an idle push.
It uses the same IPC/WS retention rule as thoughts and text. The API validates
relayed event shapes before subscribers see them. No input causes a transcript
reload: the chat store merges records into an already-held conversation; IM and
team views merge the same delta into their own held transcript.

The store captures the current thought id and text offset at receipt. Its
`liveInputs` placement overlay is limited to 128 records / 8 MiB; records outside
that overlay remain in the held transcript. Ordinary inputs take budget priority
over team reports so team traffic cannot evict a person's live annotation.
`StreamingSection` interleaves a person's IM messages and pushes at those
boundaries. Owner additions stay below the live reply as annotations without
splitting its thoughts/text or changing its React identity; teammate and
cross-conversation arrivals join the existing work process without cutting reply
text (see `components/chat/transcript/DESIGN.md`).
The view combines the canonical arrival tail with the bounded overlay, using the
writer's reply association rather than renderer clock comparisons. Thought
partitions retain unchanged array identities and are not rebuilt for ordinary
text deltas. Confirmed owner additions replace their optimistic queued note with
the existing injection annotation.

Space records already have permanent IDs. App JSONL records retain the writer's
exact original timestamp and use temporary `pending-live-*` IDs until the normal
transcript read confirms their file-line IDs. Reconciliation preserves the row's
client key and source metadata. Concurrent reads match a live row by id or its
original timestamp plus source/content, so repeated older messages stay visible
and one arrival is never shown twice. The placement overlay ends with the turn;
its records remain in the canonical transcript.

Desktop input-image deltas use content-addressed `halo-file` references; remote
clients retain the portable image payload. Hidden relay action context belongs
only to the engine input and never to this event.

`agent:input-stopped` (detail-only, same transport rule) carries the person's
inputs a Stop voided, as announced, now with `inputOutcome: 'stopped'`. The store
marks them in place — the held record, the overlay entry, or the sender's own
optimistic bubble — and adds one it never showed; it does not reload. A window
that does not hold the conversation sees the stored outcome on its next read.
