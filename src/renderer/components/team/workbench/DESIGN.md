# Team task workbench

## Ownership and boundaries

This directory owns the task workspace's presentation and navigation. Persistence,
viewer relationships and lifecycle admission belong to
[`apps/team`](../../../../main/apps/team/DESIGN.md) and `apps/runtime/team`.
A task and a selected member are separate navigation coordinates. Selecting a
member must not change the task or grant access to another person's private chat.

`TaskRoom` composes the conversation, decisions and execution observation.
`TaskConversation` and `model.ts` project persisted messages into human exchanges
and compact coordination. The owner's additions to running work belong to that
work: drawn on the reply they joined, as in the chat transcript, or on their own
where no shown reply carries them — they never start a human exchange, so a
background turn keeps its live range after reload. `TeamSessionChat` remains the shared team session
transport and streaming surface. `TaskExecutionView` reuses the chat thought/tool
components; it does not implement another tool renderer. The task activity drawer
contains the selected task's team record, not a cross-task notification feed.

A member deadline belongs to one reply, not the whole task. The transcript and
lead notice use the deadline recorded by the team timer, never the viewer's
current preference. Only the desktop running that member offers its time-limit
setting, even in an office hosted elsewhere; Remote Access never offers it.
Changes take effect on restart. A missing reply establishes neither a member
timeout nor a failed assignment: the lead can see how long it waited, and a
later reply is a separate fact.

The open workbench can receive an activity update with the member’s confirmed
deadline. A cold read of the stored activity has only the timeout receipt: it
says the wait expired, without claiming the member stopped or naming a duration.
Closing the drawer alone does not discard a live update the workbench still
holds. Activity never scans member transcripts or settings to fill in a limit.

## Interaction contract

A source conversation's coordinator is never a selectable digital human. Its
activity is labelled as the main conversation, with an owner-local return link.
Saving keeps this source view open and offers a link to the separately saved
ordinary team, which has a real lead and no copied tasks or transcripts. Repeated
saves use the persisted link, never create another copy. Legacy saved teams are
repaired only on their owner's machine. A joined copy names that owner and tells
the reader they do not need to update; a failed local repair offers retry or a
new team while existing records remain readable. Neither case permits new work
against the broken coordinator address.
If the source conversation or its members are still working, local repair is
deferred and the notice offers a return to that conversation and an explicit
retry. An unfinished historical task alone never triggers this notice.

Native team conversations open in the homepage through the team module's public
`TeamConversationHost`. The homepage owns the conversation target; the host composes
`TaskRoom` without another task sidebar or member rail. Its team progress (tasks,
outputs, collaboration history and member execution) opens as a `team-task` tab in
the right canvas instead of a drawer; the tab reads its own board for the task, and
reopening it reuses the tab and reveals the requested record or member.
Team work is handled there: a notification about a task, and the task panel's entry
for a team waiting on the user, open that task's homepage conversation in its space,
on the member concerned and at the waiting decision (`openTeamWork`); the Teams page
is only where they land when the task cannot be shown there (a temporary
collaboration, or a team or space not on this computer). The list unfolds the task's
group and scrolls to its row, a team with a question waiting opens its group on its
own, and a folded group carries its most urgent task's dot. A toast about the task on
screen is not shown.
The Teams page is for viewing, never chatting. It is one task list with no section tabs
and no separate "Needs you" board: what waits on the user is answered in its task's
homepage conversation, and here it heads the list as "Awaiting your confirmation". A
question's "Reply in conversation ↗" anywhere on the page, or in a task's team progress,
opens that conversation at the question (`replyTarget`); only the team progress covering
the chat on a phone answers in place. The member strip in the header (and the
collapsed bar's team avatar) opens the members as a page in place of the list, where a task
opened stays beside it; a gear opens team settings the same way at a narrower width (closing
any open panel), and Invite sits beside Run. Its back arrow returns where the page was
opened from: a page opened from the homepage (a team avatar or "View in team" in the
conversation list, the team name in the progress beside a chat) goes back to the
conversation that was on screen, simply shown again when it is still selected there
(`openPersonTeam` remembers it, `returnToConversation`); one picked from the team list
goes back to the list. The list groups tasks: "Awaiting your confirmation", "In
progress", "Waiting on others", every other open task under "Not in progress" (named for
what all of them share, as work merely left quiet sits there too; each row says why it
stopped), "Completed"
(newest finished first, its rows dimmed so finished work stays quieter than live work) and
plain chats under "Q&A", folded by default with a blue dot on its heading while one runs.
A row is two lines: its title, shown as written (projects name their work in their own
ways, so no prefix is split off as a tag), with when it last moved at the right and no
member faces; then its one fact, in grey (a question or a failure is told by its dot and
its group, so a stopped group never reads as a wall of red or orange). Rows count neither
subtasks nor outputs; those are told inside the task.
"Not in progress" and "Completed" show ten rows and open twenty more a step ("View N more",
"View N earlier") until "Show less"; folds are kept per team for the session. A search
lists every match in one run without groups. The source menu groups its choices: all; mine,
involved, others; scheduled, IM. Scrolling
past the team name, or opening a panel that fits beside the list, collapses the header to
one bar across the page: the team avatar, opening its members; the name, with where it
stands right after it; under it the goal in one quiet labelled line, cut to fit and
folded with the bar (the whole text on hover, never opened in place); the actions. With a panel the bar spans the list and the panel,
which scroll apart, and puts every team action, "Start task" first, behind one menu so
the panel's own action leads; too
narrow, the panel covers the list instead. Docked, a task panel's action and close sit
on its title row, and a slim bar carries them once the title scrolls away. Every way into a
conversation is an outward action ("Start task", "Open conversation", "Chat with
…") that lands on the homepage. A task's side panel (`detail/TaskPanel`) reads like
an AI client's answer: a brief card, decisions answered in place, the team scene, the
lead's plan as a subtask timeline headed "Work process" with "Subtasks done/total", and
its outputs. The
way into the collaboration record ("Collaboration record · N exchanges", counting
messages and replies between members) closes the scene, under its latest exchanges;
without a scene it closes the panel. The panel has no transcript or composer.
"Open conversation" opens the task on the homepage in place: a conversation someone
started reopens, and a scheduled, manual or webhook run opens as a conversation of its
own that joins the homepage list once a person writes into it. A task someone else
started opens the same way: the user writes through their own digital human there.
A step unfolds in place into that step alone (`subtaskRecord`): what it was asked (the
poster's first message to the assignee after posting it, before their next step was
posted), its status updates, and its closing note and result file. Exchanges between
members live in the collaboration record. Steps form one
timeline with no time column, done first, then failed, waiting, running and not
started. The brief card above already tells what went wrong or waits, so such a step
is only its colored node and a word beside its member (the reason on hover); a waiting
one carries no Answer of its own, as "Needs attention" above is where it is answered. Each step opens with a row level with its node, its
member with an avatar (turning to that member, as below) and, at the right, when
it started and how long it took (running: so far); the title follows, since delegated
titles are long message openings; then one line of what it did: a running step's latest
progress, or a finished step's closing note (its first line that is not the title). A
folded step does not show its result file: Outputs below already lists it with who made
it, and the unfolded step carries it.
Answered questions sit on the same timeline at the time they were asked, as one quiet
row marked by a chat bubble rather than a status dot so they never read as pending, laid
out in columns so a run of them lines up: who asked, what, whom (a green check once
answered), the date only where the day changes, the time, and how long it was waited
for, an hour or more a step darker so the long waits show down the column. Narrow, whom,
date and wait step back to the row's hover text. They unfold
into the question and the reply. A step's duration leaves out waits someone else asked for and keeps its
assignee's own, named. A finished task's status line adds how much of its time went
on waiting for answers (overlaps counted once; whom it waited on when one person,
else how many), only when it is at least a minute and a tenth of the time, and leads
to these questions. The timeline folds away from its heading.
Hierarchy comes from type and space; the team scene is the panel's only grey surface
and the brief its only bordered card (`BriefCard`), one faint-bordered shell in every
state, never a side bar. Running, its small heading says the kind of news (progress;
needs attention in amber or red with a matching dot, the card then faintly tinted and
bordered in that color; a decision card wears the same tint, `toneSurface`; progress and results stay untinted). Work stopped partway heads
"Stopped partway" in amber, untinted, as nothing went wrong. Work held only on someone else's answer (a
member waiting for its own owner) is amber in heading and dot but untinted, as nothing
is the user's: one such hold heads the card "Waiting for X to confirm · Waited N",
its line says who asked with the question under it in up to two lines, and, with no
subtask moving, the footer leads to that member's work. Each line that needs the user opens with the
member's face before their name, both turning to that member as everywhere else in the
panel; the panel adds no
buttons, its decision cards sit right below. A footer past a
hairline names who is working on which subtask (not those failed or waiting, told above), leading to their work (else how many
subtasks run). It names only what the status line does not.
Outputs are small tiles in a grid that fills the width (columns of at least 240px): the
file, then who wrote it · when in faint text beneath, so name and facts sit together.

When anything needs attention, the brief is a small table (`AttentionCard`) with no column
heads: member, state (a tinted chip: errored, awaiting your answer, awaiting confirmation),
who has to act, said in full so no head is needed ("Needs you to answer", "Needs Ann to
handle it", "Needs Ann to confirm", "Needs Ann to resend"; never blank: a timeout, service
hiccup or blocked subtask is not retried by the runtime, so it falls to the lead while the
task runs and to you, with "Continue in conversation", once it has stopped), and what it says in one
cut line of plain text, markdown marks dropped (the whole text on hover), ending in when it was asked and, for a question for
the user, a quiet amber link to answer it, never a solid button; failures first; the
heading counts them all once, as each line already names its kind. The card itself stays untinted, a faint grey
heading strip over hairline rows; colour sits only in the dot and the chips. Narrow, each
line folds to two rows with the note under the rest. Pointing at a member in either place lights it in the other (a
DOM attribute, `data-linked`, never React state).
A finished task reads as a status board, not a report: the status line opens with a
green check and "Completed"; the result under it is the same card, read like a document card: the summary's
opening paragraph in up to three plain lines, an "In this summary" label over a plain list
of its section headings (else its top-level items; at most six, fading past four, else the
last trailing off with "…", as an outline always stands for more than it lists, `markdownDigest`), the subtasks left undone (rejected or unfinished, at most three,
then "+N"), and a footer past a hairline with the lead's avatar and "X's summary"
(leading to the lead's work) and, when the glance leaves anything out, Full text,
opening the rendered Markdown in place. With only leftovers the card holds just them; with neither there is none. The task panel keeps its order (team scene, timeline, outputs),
its timeline folded until asked for. The conclusion is the summary the lead closed the work with;
work read as finished off a settled board was never closed, so its lead's last reply in
it stands in (`finalReplyText`, read from the transcripts activity already loads, no
extra read), unless it is too short to be more than an acknowledgement. The leftover
lines are read off the board, so they carry no avatar. The outputs section is absent while nothing is listed: files a
command wrote are never listed, so the page cannot claim there are none.
Panels go one level deep. The collaboration record (`detail/CollaborationRecord`) is one
board at the homepage conversation's width: its title, with the type filter as text at the
end of the same row, sits under the panel bar outside the record's scroll, on its column,
above a full-width rule the record scrolls under, so it stays put while reading. It is
every exchange and report in the task on one timeline, newest first, put on the page 20 at
a time as the reader scrolls (a task can hold thousands; a jump to an older one puts on the
batches down to it first); it is the only place
members on other computers show what they said when their transcripts cannot be read.
It has no member rail and no composer. The Teams page never shows a member's conversation
as a chat, not even locked: a chat that cannot be answered only confuses, and talking is
the homepage's. A member, wherever the panel shows one (the scene and its standby pile,
the brief, the lead's summary, a step, a record card's avatar), turns to them where the
task is talked about, the same move as the progress beside a homepage chat
(`taskMemberDestination`): the task's homepage conversation on that member, or, for a
temporary team's member, the conversation that leads it. A task with no conversation
here (an IM chat, answered in its IM app; a watch-only task; a space not on this computer)
has nowhere to turn, so a member narrows the record to their own part, with a chip that
shows everyone again; that member's raw execution record (the turns as they ran, read only)
is one step further, the one way into it the page keeps, since the homepage keeps its own
beside the conversation. Its record cards' avatars lead nowhere. The scene's record line
opens the record; a link to one exchange opens it at that exchange. Opening a task, from
its list or a member panel's tasks, always starts at the overview. An IM chat's panel
says it is answered in its app instead of offering the conversation. Task rows say
where work nobody here started came from (the run's trigger, the IM app) on
the line under the title;
finished or quiet work leaves its state to the leading icon and its group: a blue dot
while it runs, a green check once done, a dot when waiting, failed or quiet. Nothing in
the list moves on its own: with rendering on the CPU (Windows runs without GPU
acceleration, VDI streams every changed pixel) a long list of spinners and blinking
faces costs every frame. Rows are parted by spacing alone and carry no member faces;
who is on a task is told inside it. Below the brief card and decisions of
team work, so what needs the user (or the lead's closing summary) comes before who is
on it, a task panel's team scene (`detail/TeamScene`) shows the same people at size:
talking members overlap in a ring (pair, triangle, square, then circle), each status
dot staying at its own face's bottom-right and layered with that face, so a face in
front may cover a neighbour's dot but no dot floats on another face, the lead marked by a bold name, everyone else standing alone with its state under its name when
it is waiting, failed or offline (working and done say it by their dot or check alone;
an unresolved failure outranks offline); faces never move on their own, talking included; at most the lead and six others, never splitting a pair, then "+N".
The scene's heading is its name alone: the faces, their labels and the pile's own group
headings already say who is in what state and how many stand by, so counts beside the
name only repeated them. Only a resting stage adds why its faces stand there ("No one
is working on it right now · N took part").
Beside it (below when narrow), parted by space rather than a rule, the members not on the task stand in their own colours (only offline faces are greyed, so
standing by never reads as offline), a green check on those who did their part. Those whose owner's computer is offline are not free for work, so
they leave the standby group for an "Offline · N" group of greyed faces under it (beside it
when narrow); the pile keeps the
stage's height, so names stay only while each group fits one row, and faces cap at two rows
free and one offline before "+N". Once the task is finished the scene shows no live state (a failure or wait along the way stays in the steps): the stage keeps
those who did the work (the lead first, each with a green check) and the pile holds
only those who took no part. Unfinished work nobody is on keeps the scene too, never an empty stage: the stage holds the lead and those who took part, standing in a line, a check only on those whose part is done and "On standby" under the rest; work a person ended unfinished shows them the same way with no checks, as no one earned one. Only open subtasks show it stopped partway: its brief then says where it stopped (the open step, or how many are left) with a way back into the conversation, and its row says no one is carrying it on. Team work with no open subtask makes no such claim, since nothing tells whether it is finished; it reads "Idle" with its latest summary. End task appears beside Open conversation for unfinished team work that is not running, waiting on others included, on the host or the machine that started the task, never on a plain Q&A chat (nothing to stop) or an IM chat (its next message would start a fresh session rather than pick the task up). Ending work with at least one board subtask, all of them done, files it as finished, not as ended by hand, even when it had stopped or failed before; anything else, work with no board subtask included, is ended by hand. Ending asks first with a red confirm, naming who started the task when that was someone else; ending work that waits on others withdraws the confirmations still waiting on someone, on their machines too, and the confirm says so. Only its owner's new message picks work they ended by hand up again; a colleague's message is refused with "This task was ended by its owner", and a node that only joined the team cannot pick it up either. Finished work is picked up by anyone's message. If the end is visible before the team host confirms processing it, “Check again” checks only that host’s confirmation, not whether every remote member has stopped. Ended work files under Completed in gray as "Ended by me" or "Ended by <name>" ("Ended manually" when who ended it cannot be told), with no success summary. On the stage a done badge is a check, never a bare green dot, which
would read as "online" there, a little larger than the other dots so the check stays legible;
the check is the stage's alone, and switchers, rails and lists keep the plain dot. The stage and that pile keep one height, so members joining
or leaving slide into place instead of resizing the card; reduced motion drops the
slide. Under them, only while someone is working, the one exchange still inside the talk window (failed deliveries left out, Markdown marks dropped), opening the collaboration record at itself; otherwise just the record's link. A run is titled by
its summary, else as work toward the team goal, never by the team's name again. Under
the team name one line says where the team stands (a failure, a decision for me, how
many tasks are live, else idle) and what it finished this month with how many outputs. Both entry
points access the same retained team records.
The homepage draft invites ordinary conversation, not task creation; starting a
conversation persists its scope but does not itself assign board work. Member turns
may explicitly create board tasks. The homepage does not offer a complete-task action
for an ordinary conversation; its internal lifecycle remains unchanged.
The homepage room has no pane header: the title lives in the app top bar (also on
mobile) and renaming belongs to the list row menu. The member row above the composer
is the conversation bar, starting at the left edge with nothing beside it: the team
progress opens from its status, and "view in team" stays in the list row menu. It
concerns the conversation, not the message, so the composer itself stays identical to
the personal chat composer, editable or locked.
The conversation bar is one capsule: the avatars, the members toggle (an upward
chevron, with "+N" before it when avatars fold) that opens the all-members panel, a
divider, then the conversation status. Each part opens what it shows: the status
opens the team progress, never the member list. It carries no arrow (the send button
below already has one); on hover it fills like the toggle under a "View team progress"
tip, and where there is no progress to open it is plain text. The status tells what
needs the reader or is under way, not who is in the team. The status is an icon and a summary (who waits for the user, whose
message did not arrive, who waits for a decision, who besides the lead is working, or
"completed" with the output count, by the same rule as the progress canvas's
`taskProgress().finished`, else "team progress") and, when the board has
tasks, a done count with a bar filled by done tasks (blocked ones in amber); it is
absent while there is no progress. The status always reads in full: when the row is narrow the bar
gives way first, then avatars fold into "+N". A failed member's avatar carries a red dot
that clears once that member acts again. Nothing opens on its own. The stream has no progress card.
A temporary space collaboration has no task selection at all: its one
conversation (`kind: 'collab'`) is the room, so it is never a choice — the task
list, its search and filters, the way to create a task and the links that leave
for another task are all absent, leaving the room and the members beside it.
Task activity is a modal drawer bound to that selection; it has no independent task selector.
It contains unfinished work, outputs, coordination history and internal member
reports. Switching the selected digital human changes only the member view inside
the current task. Every team member uses the same conversation and execution
renderer; a teammate-owned digital human is read-only and keeps its ownership
boundary visible: the composer stays in place, locked, with the reason written inside
(also when the owner's computer is offline).
A local member's reply shows its "changed files" footer as in ordinary chat and
opens the changes in the right canvas (`TeamSessionChat` provides the scope; the
process is read from the member's own transcript). A remote member's replies have
no local transcript, so their footer stays a plain summary.
What a member received right before its reply (non-failed collaboration messages
addressed to it) is the cause of that reply, so it is drawn on the reply's sender
line as in ordinary chat ("Lead · Received a message from X"), expanding to the full
text; it is not a separate collapsible card. Messages the member sent, failures and
anything not followed by a reply keep the collaboration segment card in the Teams
workbench. On the homepage, what the member handed on right after a reply is drawn
under the reply of the turn that sent it as one "Lead · Sent a message to X" line, styled like the sender line, that
expands to the messages; what it received while its reply is still being written
shows as that same sender line on its own, so the reply arriving does not restyle it;
anything no shown reply carries (a turn that only handed work on, or one cut off by
the user's message) is drawn the same way, received and sent lines in order, so the
homepage never shows a collaboration segment card; a message the reply's own
work already shows (received mid-turn, matched by the request id its record and
the activity share) is not named again on the sender line; and
failures leave the stream for the conversation bar. Expanded, each message's party
name leads to that party's view in the same conversation, opened at that message,
since what followed it is read there; the footer repeats the link only when there
is a single party. A party with no view of its own (the main conversation, a former
member) is plain text and the footer leads to team progress instead. The homepage also shows a
member's replies to teammates and to their turn-end reports as chat replies, even
before the user writes to it, so collaboration reads as dialogue rather than segment
cards; replies to periodic checks stay in execution records (a run's replies to its
start are how its conversation opens), and
never a copy of the last reply follows them.
Live work there reads as a reply being written in personal chat (sender name,
the same collapsible thought panel, streaming text) with no status frame; its
name is omitted when the received line above it already names the member. Only
failed or unavailable execution keeps the status row. An empty member view there looks
like an empty digital-human chat: the member's avatar and an invitation to write
(or "No messages yet" when the user cannot write to it), not a notice card.
A remote member whose owner is offline and of whom this computer holds no copy is
not a load failure: its view says the owner's computer is offline, offers no
retry, and reloads when that owner's presence changes. A held copy stays shown
under the offline notice and refreshes the same way.
The team header keeps the selected task visually primary: the team goal is
available on demand instead of occupying a persistent subtitle. Sidebar group
names describe the task source plainly; inbound channel work is labelled as IM
conversations, while unrelated work in the same team is labelled as other tasks.
Answers occur in the room, scoped by the persisted question's execution id,
never by a member-wide waiting flag. On the homepage the member selector sits above the composer, aligned to
the ordinary chat composer's width with no divider; the message stream uses that same width, and the composer placeholder names the selected member. It is an avatar
rail: one click on an avatar switches member, the selected member is lifted onto a sliding
thumb with its name unfolded, and a read-only member's face carries a light veil with a
lock at its center (the `[data-lock]` overlay, under the status dot; the panel's avatar
carries it too, the tip card's does not), so who can be talked to reads at a glance. Selecting a read-only member
keeps its locked composer, which names whose digital human it is and that the user
reaches it through one of their own, and offers to talk to that one instead, the
lead first when it is theirs.
Avatar status is scoped to this conversation: a steady dot at the avatar's corner
(`.avatar-status-dot`, a quarter of the avatar so it keeps one proportion at every size),
blue while the member has a busy row for this execution, orange while one of my
members has a pending question here, red after a failure; the panel's avatars carry the same dot.
Every avatar's card, the selected one's included (hover-capable pointers and keyboard
focus, never touch), opens from the bar's left edge on the panel's surface (a card, not
a dark tooltip): avatar with name and lead/role, its state in this conversation
(read-only members included), the duty in this team and, for a digital human of this
computer, its own description, both in full (they scroll inside the card past a
height, never clipped), then below a divider who may message it with the owner's
offline state. The card is a surface of its own (`MemberRailCard`): the pointer can
cross onto it (a bridge covers the gap and it gives way only after a short grace), and
the whole card, or "View details" in its header for the keyboard, opens the member's
profile in the team progress (`profileAppId` reveal). Switching member and answering
stay on the avatar and in the panel. The rail is left-aligned so switching never shifts the avatars before the
selected one, and it fits the width left beside the status (at most eight avatars);
larger teams collapse the rest behind a "+N" chip. The all-members panel opens upward
from the bar's left edge: an "All members" header (the done count and bar stay on
the bar itself, not repeated here), then every
member grouped into needs your attention (waiting for me or failed), working, my
digital humans and other read-only members, each with what it needs or is doing; a
waiting member offers Answer, a failed one View. A member whose owner's computer is
offline has a faded face and reads "Offline · owner" instead of its stale work, and
never sits under working; on the rail its face fades the same way, without the
working dot, and its card drops the stale work for the offline line. Search appears past eight members;
keyboard navigation always, without on-screen key hints. It has no footer: the team
progress is the status's job, never a second step through the member list. The current member, my members waiting for me and recently picked members
(kept in memory only) stay on the rail; shown avatars keep team order and never trade
places. The chip carries a dot when a hidden member is waiting for me. It remains
present when input is read-only or unavailable. The order stays lead,
owned, then other members in roster order. Only owned digital humans and local temporary collaborators in this work may send. New homepage
conversations default to the actual lead even when read-only; a task someone else
started that one of my members took part in opens on that member (read from the
board, with no fallback to the lead until the board is known); an existing task otherwise
opens on the member it was held with (`memberAppId`) before the lead; a missing remembered
member requires a new explicit choice. Switching preserves the conversation and
per-member transcript and draft, never opens private chat, and a team that fits the
rail needs no overflow chip.
An ordinary conversation that started a temporary team (`TeamCollabBar`) shows the
same conversation bar above its own composer, aligned the same way, preceded by a
"Temporary team" tag. The conversation itself leads that team, so the user keeps
talking to it: no member is selected while the conversation is shown. An avatar
shows that member's work in place of the chat (`TeamCollabMemberView`), selected on
the same rail; the composer stays locked, says temporary members cannot be messaged
and offers "Back to main chat", the only way back besides the member or team going
away. The rail gains no main-chat item. The panel groups the
non-waiting members as "Members" rather than "my digital humans" and has no way
into the team view; Answer opens it where the decision is answered, and member
reports in the conversation link to it. The progress canvas of a temporary team
carries the same tag and the action to keep the team (then to open the saved one).
Its members, like the bar's, are read from the task board, and a collaborator shows
its given name rather than the id-suffixed handle it is addressed by
(`memberDisplayName`). A temporary team's lead
may hand work out by message alone; while its board is empty, each member the lead
wrote to is one subtask (`delegatedTasks`), done once the member has answered the
lead's latest message and is not at work. A board finding counts as an answer, as does
the closing text of a member that wrote back to nobody (filed by the runtime as its
`reply`), and a
member that has answered before may leave a closing word unanswered: a successful
turn files nothing, so once that message arrived, the member is idle and no failure
followed, it is settled. Until then it is titled by the lead's first
message; once done, by the opening line of the member's report. Such subtasks keep
the order the work was handed out, since it usually passed from one member to the
next. This reading
feeds the bar and the canvas alike, and the main process applies the same shared
reading (`shared/apps/team-delegations.ts`) to the task list's subtask counts, so the
list, the bar and the canvas settle to completed together; a board task, once there
is one, replaces it. Failures are read the same way (`shared/apps/team-failures.ts`):
a lost message needs a later successful reply on the same exchange from its
recipient to its sender. Resolve exchanges independently before displaying the newest
outstanding problem per member. A failed turn needs a later successful execution by that
member in the task. Working temporarily hides an alert; a send, finding or board
completion does not prove recovery. Ended work keeps failures in history only.
The main process reads each unfinished task's whole record and hands
the list its newest open failure (`TeamConversation.failure`), so a stopped task the
panel calls stuck is never a quiet grey row in the list. Only the explicit Test
connection action in the shared progress brief checks affected standing members' models.
It stays disabled until the whole task's check finishes, even as individual warnings clear.
Temporary collaborators keep their warnings but cannot trigger a probe.
Opening a conversation or its details never runs a probe. A checked model leaves the task stopped but without the
red alert; the person can continue it. A later failure has its own activity id.
The Teams workbench retains its original composer selector and member rail.
Member details remain an explicit action in team management.
The client remembers the last task per team and member choice per task. An
explicit decision entry instead selects the relevant member and question.
Management workbench guidance explains task scope and links to active tasks. Member work
links navigate to that task and, when owned, that member; status does not inject
another task's context into the current conversation.
Internal member conversations expose the latest execution as a row below
collaboration messages, open while it runs, with the existing thought/tool
rendering inline at full width under the row's own status (no second frame).
Human-facing conversations use their normal process display without a duplicate
status row. Completed internal execution stays collapsed; older rounds remain in
execution history. Task activity can drill into a member's execution inputs, persisted results and live work using
the existing thought/tool components. Read-only state snapshots recover local
work already in flight; remote work uses the existing stream and replicated
history. Missing execution events are reported as unavailable, not interpreted as
a stalled agent. Conversation subscriptions are reference-counted across mounted
views so closing an inspector does not unsubscribe the chat beneath it.

Decision requests occupy their creation time in the member conversation. Their
request and answer are also append-only team activities, so every teammate sees
the blocking question and its resolution while only the digital human's owner
receives controls. Another person's decision never enters the viewer's "Needs my
decision" group. A fixed
composer reminder locates unanswered requests, switching the owned member when
needed. Answered cards retain the answer and timestamp with an expandable original
question. The activity store supplies this history after reopening; pending team
detail supplies immediate requests, and response events update the same records.
When a tool receipt identifies the request, its card follows that turn's thought
panel, before the persisted reply. Live requests follow the streaming work;
unmatched historical requests retain their own timestamp position.

Task rooms contain human exchanges with the selected member, interleaved
with compact coordination segments. Only directed messages involving that member
in the selected task qualify; prior collaboration does not expose unrelated acts.
Consecutive coordination is grouped between human exchanges, collapsed by default,
with the latest three messages on expansion and a link into full task activity.
Delivery failures remain visible. A member's conversation becomes human-facing
from its first human input in that task: later assistant results remain in the
conversation even when a teammate or system notification resumes the work.
Earlier internal results are not backfilled, and other member/task histories do
not confer this audience. Raw team inputs remain outside human message bubbles.
Internal assistant results from conversations without human input and shared
board records stay in task activity. Actual system inputs (turn-end reports,
periodic checks and run starts) appear there as collapsed notification records,
with consecutive notices grouped per recipient and full input text on expansion.
Human-facing results are not duplicated in task activity.
A record's text is shown whole when short; longer text shows its first three lines as
plain text (Markdown marks dropped, line breaks kept) and opens in place into the
rendered whole, rendered only once opened, with Collapse below it.
Activity groups are newest first by their latest record; expanded groups and
conversation coordination previews retain chronological order. Interacting with
the activity history holds its visible records steady; newly arriving records
are revealed through an explicit update button instead of shifting the reader.
Every place observing one task (the homepage conversation, its canvas progress, the team page's panel, a temporary team's bar) keeps its own `useTaskBoard`, but their board and roster reads for the same team and epoch are shared while in flight, so one team event costs one read; live events merge into each board.
A work pulse (`team:updated` with `changed` of only `status`/`work` and `activeEpochIds`) is taken in place: task rows mark `active` from the list, and a surface showing one task (the homepage conversation, canvas progress, a temporary team's bar) takes who is working from that task's roster, which its `useTaskBoard` re-reads on the pulse; the homepage conversation renders its room from that board roster for this reason. Only a surface listing every member's work, a mounted team page, holds the team with `holdTeamRoster(teamId)` and re-reads the team detail on a pulse; the Teams selection alone does not, so leaving the page for a conversation stops those reads. A task that a pulse turns active or idle is read again on its own (`refreshConversations`, which reads `listConversations` with `epochIds`), since a finish or a failure changes more than its dot; so is the task a board row or a failure activity lands in, and the task whose earlier failure a successful reply clears. Neither re-reads the whole task list or the run history. A pulse without the list (a joined node, an older host) reloads as before. The homepage list (`useTeamConversationRows`) and the task panel's team items (`team-task-items.store`) follow the same rules through `listNativeTasks` with `epochIds`; the task panel reads nothing more for a team-less person after one list read at start, and skips a pulse that moves no task it knows.
The transcript trigger carries team origin and correlation; display routing uses
that provenance only, never message text. Invalid timestamps retain their records
with an unknown-time label and sort after dated records. Activity loads member reports on demand with
bounded concurrency and refreshes them on history notifications. A missing
report is shown as unavailable rather than silently treated as empty: a warning
names the members when they left a trace in the task or failed while reachable;
otherwise a quiet line names the offline computers. A message that did not arrive
is drawn as that message, sender to recipient, with whom it was for, what their
computer is doing now and what can be done. Failed receipts retain their reason
in the activity details; being online never implies successful delivery.
Task grouping prioritizes the human creator over member involvement. Completion
is a filter/status within that relationship, not a separate destination.

## History resources and rendering limits

`team/session-history.ts` shares a transcript between chat, member reports and
the execution inspector. The first explicit read uses the existing full-history
API; subsequent reads merge the changed sequence tail while a reader remains
mounted. The last reader releases the retained transcript.
`workbench/execution-state.ts` similarly shares one polling loop per execution
and stops it when the last observer leaves.

The conversation renders 50 rows per page, task activity renders 50 groups per
page with at most 20 records per group, and execution history renders 30 turns
per page. These are DOM limits, not server-side history pagination: opening a
large history still incurs its initial full response and in-memory projection.
The team detail's 500-record live window is a refresh buffer, not the complete
selected task history.

## Work-scoped collaborators

The selected board supplies its own members and roster. `detailForTask` combines
that snapshot with team configuration only when both team and epoch match. The
projection is local to the task room, member rail, activity, decisions and history;
standing team settings always receive the original permanent roster. A temporary
participant's details open its work execution instead of a permanent-person editor.
A local participant needs an explicit local workspace before its composer is
editable; a remote participant remains read-only.

Task switches retain a requested or remembered member until the matching board
arrives, then validate it against that roster. Member and status notifications
refresh only the selected work's `EpochRoster`, with a short burst coalescing
window and one request in flight. They never reread activity, tasks or findings.
Full-board reads occur on entry, explicit retry or a gap in the activity buffer.
A later membership snapshot survives an older full-board response; requests from
a prior selection cannot replace the current roster. A missing roster from an
older server retains the standing projection;
an explicitly empty roster stays empty.

A standing goal is optional. Manual team creation accepts an empty goal; AI roster
proposals still require a concrete brief. Empty goals have no header popover, and
starting work without one opens a new task for the user's instructions. Editable
settings retain the optional goal field so it can be added later.
