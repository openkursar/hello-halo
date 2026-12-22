# Transcript scrolling

Primitives for every chat transcript: space chat and digital-human chat (one
page, `ChatView`), IM sessions and run detail (all through `MessageList`), and
team sessions (`team/TeamSessionChat`).

## Decision: no list virtualization

Chat rows vary widely in height and keep changing after they render (markdown
and highlighting passes, images decoding, thought panels expanding, the live
turn growing at the bottom), and reading is anchored to the end. A JS
virtualizer has to estimate unmounted rows and correct `scrollTop` as real
sizes arrive. Those corrections compete with the reader's own scrolling — the
view jumps, or cannot reach the end until enough rows have been measured.

So the browser owns row heights and the reader's scrolling. The code writes
`scrollTop` only in the few deterministic cases below, always from measured
positions, never from estimates. Cost is bounded instead by:

| Concern | Mechanism | File |
|---|---|---|
| Layout/paint of off-screen rows | `content-visibility: auto` + `contain-intrinsic-size: auto <estimate>` per row | `row.ts` |
| What each row needs from its neighbours (drawn or not, key, previous cost, injected messages) | Derived again only from the first message whose object changed; rows before it are kept. A change at the head (another conversation, an older page) or a repeated key builds them in full | `transcript-rows.ts` |
| How many rows React builds | Mount the newest N rows; mount older pages as the reader nears the top. At most `MAX_LIVE_ROWS` rows are live: past that, the rows farthest from the reader are retired to placeholders holding their **measured** height, and come back as the reader nears them. When the source pages older history in (digital-human transcripts), the window follows the rows it showed and the view stays on the same row; at the top of everything loaded it asks the source for more (`onLoadEarlier`). | `useHistoryWindow.ts` |
| Following new content | ResizeObserver re-pins to the end while following; while a turn streams it glides there over a few frames instead (`glideStep`: a fixed share of what is left per unit of time, any frame rate), so bursts of text slide in rather than jump; viewport changes, caller jumps and reduced motion stay instant; upward intent (wheel, touch, keys, scrollbar grab) detaches immediately and stops a glide on its next frame; growth the reader just caused (a click or key inside) is left in place unless a turn is live | `useStickToBottom.ts` |
| Keeping the view still when content above it changes size | The follower's own anchor: the first element starting inside the view keeps its position. Native `overflow-anchor` is off — the browser's anchor choice skips contained rows and can land on the live area at the end | `useStickToBottom.ts` |
| Restoring a reading position | Message id + offset, not scrollTop | `position.ts` |

Do not reintroduce a virtualizer for transcripts. Fixed-height lists
(conversation list, spreadsheet viewers) are a different case and use one.

### Retiring far rows (the live-row cap)

"Never unmount" held DOM and React work proportional to everything the reader
had scrolled through — a 2,000-message conversation read to the top is ~230k
nodes. The window therefore keeps a live range of at most `MAX_LIVE_ROWS`
(300) rows. A row leaving the range is measured first. `HistoryHeights`
keeps those heights by row key, aggregating adjacent placeholders into one
spacer on each side. Rows skipped by a jump or appended while reading earlier
history use their tier estimate until measured. Both spacer sizes and scrollbar
hits use the same sums, cached in blocks and invalidated on measurement or
from the first rebuilt row. A scrollbar hit inside a spacer restores the row
and its offset, not the spacer element. No rows above `start` are represented.
Explicit jumps start with the initial window budget, not the live-row cap.

- Scrolling up past the live range mounts the rows above it again (or older
  history) and retires rows at the bottom; scrolling down does the reverse
  through a sentinel after the last live row.
- `scrollToBottom` and a search jump (`reveal`) move the live range first.
- A jump that skips the sentinels (scrollbar drag, End/Home, a click in the
  track) is caught on scroll: if no live row is in the viewport, the rows at
  the viewport's top are made live (`recoverViewport`); reaching the end makes
  the newest rows live, so following never resumes over placeholders.
- Row estimates (`row.ts`) are tiered by content length, so a never-seen row
  entering the view shifts the scrollbar less.

## Rules for row content

Rows are contained (see `row.ts`):

- Anything that must escape the row — tooltip, menu, modal — is portaled to
  `document.body`. An in-row `position: fixed` element is trapped in the row.
- Do not read layout (`getBoundingClientRect`, `offsetHeight`) of every row;
  it forces skipped rows to render. Query the one row you need.
- Rows carry `data-transcript-index` (absolute index) where the history window
  is used; message elements carry `data-message-id`.
- Rows are keyed by `messageRowKey` (`utils/message-row-key`), never by index: a
  page prepended in front must not rebuild the rows below it, and an optimistic
  message keeps its bubble when its persisted twin arrives (`Message.clientKey`).

## When a message was sent

Times stay out of the way: no time on each message and nothing floating over
the transcript. `MessageList`, a team member's chat and a team task's
conversation draw one quiet `TranscriptTimeLabel` inside the row of each
message that begins a stretch of conversation: the first row, a new calendar
day, or a pause of 30 minutes or more (`showsTimeLabel` in `time-label.ts`). A
reply right after the message it answers never gets one, as the question
already says when it was asked. The label reads "Today 09:41", "Yesterday
15:20", then the date with its time (`formatTranscriptTime`). Whether a row
gets one is decided from the row and the drawn row before it, never from
which rows are mounted, so a page of older history never moves a label. The
label is part of its row, so keys, indices and measured placeholder heights
stay one per message.

## Scroll ownership

Only these hooks write the transcript's `scrollTop`. Surfaces call
`scrollToBottom` / `scrollToMessage` on `MessageListHandle` rather than
touching the scroller. Space and digital-human chats also expose the loaded
standalone user rows through `PromptNavigation`. Its index follows the same
tail rebuild as the rows. A mark can cover several prompts; precise selection
then uses a fixed-height list. Only the open grouped picker searches, and only
on input, across loaded user prompts. Matches retain the original prompt index
and text offset, never a copy of the transcript. Hover never mounts history. A prompt jump leaves
room below for the answer; search jumps center the row on the scroller directly
(`revealRowInView`); `Element.scrollIntoView` would also scroll the app shell's
`overflow: hidden` ancestors. A far jump is instant and re-aimed for a few
frames, because the rows it crosses change from estimated to real heights as
it lands.


### Inputs received while the turn runs

The shared `StreamingSection` places a person's messages (IM additions) and the
digital human's own pushes at their receipt boundary, using the thought id and
text offset captured by the chat store and the existing `MessageRow`; the stored
record splits the reply at the same place, so a reload looks the same. The
owner's additions appear together in `InjectionAnnotation` below the reply:
they never partition thoughts or text, change the reply's React key, or mark
earlier work complete. Older partitions keep their references; a plain text
delta updates only the final streaming bubble.
History omits only an exact live record (id, or original timestamp plus source
and content), keeping older identical messages. On turn completion the normal
transcript read replaces these temporary rows without a per-input history read.

A teammate's message or another conversation's message read while a reply is
written (an *arrival*, `arrivals.ts`) joins that reply's thought/tool process at
its receipt time — never a text partition or a fabricated tool result — live and
after reload. Renderer-only thoughts carry the original record; SDK thoughts and
stored records stay unchanged, and only native thoughts drive the streaming
bubble's tool-transition detection. A reply that did no work has no process to
join: its arrivals are drawn after it as the received line below — never as a
process of their own. Live,
the same holds for the part of a reply after its last split: arrivals with no
work of its own beside them are drawn after it until work joins them. Thought durations count only native steps. A teammate's or
another conversation's delivery
that opened a turn (`inputMode: 'turn'`) is that turn's cause, as a person's
message is: consecutive ones right before the reply they opened are drawn on
its sender line ("Halo · Received a message from X"; for another conversation
X is its title, cut short, followed faint by the sending AI's one-line summary),
not as rows; while the
turn runs, those at the transcript's end or before its placeholder are drawn on
the streaming reply the same way. A delivery with no reply after it (none yet
and no turn running, or a person's message in between), or that no drawn reply
claims (older history, remote records, a scheduled run's one-way notice), is that same received line on its own;
consecutive ones from one team, or one source conversation, share one line, drawn on the run's first row
(the rest are empty rows), so deliveries never read as cards. A cross-conversation
record stored before it carried `inputMode: 'turn'` is such a line on its own,
never attached by position. A search or reference jump to an opener drawn on a
reply lands on that reply and opens its sender line (`openerOwner`).
The runtime's own wakes to a lead (turn-end reports and periodic checks,
`isTeamSystemNotice`) are read by the model only and are never drawn — not as
rows, arrivals, openers or live inputs; the team bar carries that state.

`transcript-rows` attaches an arrival only when the writer's `inputReplyId` names
the reply right before it across system/injection records, and never a push;
an opener only to the non-push reply directly after its run, where the writer's
`inputMode: 'turn'` already says it opened the next turn.
These are receipt positions, not claims about model consumption; adjacency or
timestamps alone establish nothing. Views that draw their own selection of a
transcript (the team task room) take the same attachment from `inputsByReply`.
While a turn runs, `liveArrivals` takes the
turn's arrivals from the stored records after the turn's start (its placeholder,
or the input that opened it) together with the bounded overlay, because the
partial reply they name is drawn from the stream, not the transcript. Grouping
uses the existing incremental tail rebuild; historical thoughts stay lazy-loaded
and arrivals join them once loaded.

A person's input that a Stop voided before it was read keeps its place, with a
"Stopped, not handled" note (`inputOutcome: 'stopped'`), live and after reload.
