# services/email-mcp

The email and calendar tools (`halo-email`). The module knows mailboxes, not
where they come from: the caller hands it an `EmailAccountSource` (accounts.ts),
read on every tool call, so settings changed or a sign-in that ended
mid-conversation take effect on the next call. `apps/runtime/mail-accounts.ts`
composes that source from the person's own settings and the mailbox an
organization sign-in brings; this module never imports either.

## Mailboxes and message ids

- One mailbox is used without naming it; with several, a tool that writes
  (send) refuses until the model names one by address, and reading tools take
  an optional `account`.
- A message id carries its mailbox and folder: `<address>/<folder>/<uid>`
  (message-id.ts). That is what lets a reply or forward go out from the mailbox
  the original is in, and lets read/move/mark/delete work without a `folder`
  parameter. The parser splits at the first and the last `/`, so a folder name
  with `/` is safe; an id only acts on a mailbox the current caller lists.
  Older bare UIDs (`10841`) are refused with "list again", which the model
  recovers from on its own. Single-mailbox users therefore saw the parameters
  and id format change once; the tool descriptions stayed the same length.

## Calendar

The three calendar tools are registered only when some mailbox the turn may
use has a CalDAV URL (`opts.calendar`), by one rule for every entry: space
chat, digital humans and automations (`calendarOffered` / `calendarOfferedNow`
in mail-accounts.ts). A digital human or automation marks the server with that
bit, and a space conversation reports it as its toolset's `variant`, so in
either a calendar that appears or goes rebuilds the session at the next turn.
A space conversation has email only in a build whose organization sign-in
brings a mailbox. With several
mailboxes, one without a calendar answers calendar calls with what to set up.

## Passwords

Only `connection()` carries a password, read when a connection opens and not
kept: the IMAP client drops a closed connection. A server refusal goes through
`refusedPassword`, which tells the account (`onPasswordRefused`) so it is not
tried again. For IMAP every failed login counts as a refusal except one whose
reason code says the server is only busy or down for now (`UNAVAILABLE`,
`INUSE`; `isPasswordRefusal`): another try of a refused sign-in password can
lock the account, so an unknown reason is taken as a refusal. `verifyMailSignIn`
logs in and out with a 15 s connect limit; settings use it before saving a
password, and the organization mailbox before its first real connection in a
run (mail-accounts.ts), which is refused unless the check confirmed the
password.
