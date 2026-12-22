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
- Message ids are opaque to the model. `m1.<fingerprint>.<folder>.<uid>`
  (message-id.ts) survives address masking and session rebuilds. The folder
  is the exact IMAP name from list/search in base64url; only user-supplied
  folder choices need alias resolution. The fingerprint is the first 96 bits
  of SHA-256 over the normalized address, folder and UID. It detects copying
  errors, not forgery: access comes only from the current caller's list, and
  exactly one mailbox must match before a message can be read or acted on.
- Legacy `<address>/<folder>/<uid>` ids, including bare account names and
  nested folders, still work. Masked or stale addresses never fall back to a
  different mailbox; the model must list or search again, as for bare UIDs.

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
