# Organization sign-in

`product.json` may declare `enterpriseIdentity` with a localized `name`, a
provider module path relative to `product.json`, and `toolCredentials`. Without
that block there is no provider load, state subscription, resume listener or
credential work.

The provider must implement version 2 of
`src/shared/interfaces/enterprise-identity-provider.ts`. It owns restoration,
sign-in, renewal and the session itself. The host owns a display-only projection
in catalog order: `loading`, `unavailable`, `restoring`, `signed-out`, or `active`
with ready, expired and missing capabilities. It starts loading on demand, not
at launch. Reading the cached projection does not activate the provider. A
transient load error is retried on the next state request or sign-in; a contract
version mismatch is unavailable until restart. The host validates provider
snapshots at runtime. Invalid snapshots, including a settled capability without
an opaque subject, invalidate pending issuance, withdraw existing credentials
and project `unavailable`. System resume rechecks local expiry and coalesces
provider verification; a network failure does not sign the user out.

The provider returns a sign-in URL and flow ID, and may list further HTTPS
origins its page can take the window to, such as an identity provider's consent
page, so no step leaves Halo for the system browser. The host opens the URL in a
sandboxed, temporary desktop window restricted to those origins (exact origins
only; frames stay on the origin of the page holding them), using Electron's
default system proxy. One attempt deadline covers
provider activation, `beginSignIn` and the window. Snapshot changes do not end the
window. Repeated requests of the same intent join the attempt. A conflicting
request returns `busy` instead of claiming the other attempt's result, and
focuses the existing organization window if it exists. It never opens or
closes a direct account's login window. Explicit sign-out, device
unbinding, user close and timeout invalidate the attempt and close its window;
any late flow ID is cancelled, and a late outcome does not settle the attempt.
A locally completed sign-out cannot be undone by an old flow's provider events.
URL, flow ID, subject and credentials stay out of renderer state.

Switching how the person signs in is asked first, in place on the card that
offers it (a dialog would close the composer popover): it ends the session with
the `session` scope, keeping this device's authorization, and only after that is
confirmed opens the sign-in with `chooseMethod`, which the host passes to
`beginSignIn`. The provider then offers every way in and starts none until the
person picks one, so a way this device could complete silently cannot sign them
straight back in. Closing that page leaves them signed out; a sign-out that
cannot be confirmed opens nothing. Retry repeats the unconfirmed sign-out scope
and only then opens the chooser; it does not start an ordinary sign-in. The
switch's sign-out checks the host for an in-flight sign-in before ending a
session. Providers that ignore the option keep their
usual page. An independently signed-in model account has no organization
session to end: its Switch opens the chooser without signing that account out.
The footer shows the provider's optional `method.label`, or the configured
direct sign-in label for an independently signed-in account. A provider may
include a displayable `account.username` beside `displayName`. If it knows only
the username, a model account issued for that exact username can supply the
display name. Halo never substitutes the opaque subject. The same login and name
are what the AI's status reminder names as the signed-in owner; a provider that
reports only a name gets no login there, so one that knows it should report
`username`. The subject is never given to it. Each catalog capability may
carry a one-line `description` (a string or locale map, resolved by each client
in its interface language) and a generic `icon` name; the host drops invalid
values on their own. Without them the card lists names only, as before.

Each build-owned credential binding declares a tool ID, capability, audience,
environment variable and optional non-secret static variables. The CLI launcher's
credential preload reads `<userData>/enterprise-identity/<audience>.json` only
at tool start. It has the same `{ token, expiresAt }` format, written atomically
with restrictive local file permissions. A credential expires no later than its
capability. One unreferenced timer drives expiry and renewal. Transient renewal
failure keeps any unexpired token; retries back off by 30 seconds, 2 minutes and
5 minutes. Provider changes and explicit verification reset the retry budget.

Withdrawal invalidates pending issuance and atomically replaces the affected
slot with an expired tombstone or unlinks it. A subject change blocks all new
issuance until every old slot is withdrawn, even if display names match. Failed
withdrawal is reported and does not permit replacement issuance; an already
running launcher can still read the old value until withdrawal or its own expiry
if the filesystem rejects both operations. Sign-out and device unbinding
withdraw local slots before contacting the provider. Quit withdraws synchronously;
configured startup clears or detaches leftovers before allowing issuance.

If a provider cannot confirm an explicit sign-out, the state retains its original
scope in `pendingSignOut`. Both cards offer Retry instead of starting a login.
Retrying a device unbind never reduces it to a session sign-out, and finishing
an explicit sign-out opens no sign-in window.

`state`, `sign-in`, `sign-out` and `retry` use typed IPC. Retry attempts pending
withdrawal or resumes the interrupted sign-out, re-reads a cached provider or
activates a temporarily unavailable one, and resets issuance backoff. A permanent
contract mismatch does not offer activation retry. Unconfirmed withdrawal is
reported separately from issuance failure and marks affected tools as potentially
usable.

A provider may also return browser cookies (`browserCookies()`) that sign the
person in to the organization's web pages. `browser-cookies.ts` writes them into
the built-in browser's shared session while the sign-in is active and a
capability is ready, always HttpOnly and SameSite=Lax, expiring with the cookie
and never later than 30 days; it asks again before the earliest expires or when
the person or the ready capabilities change, retries with the same backoff, and
validates the whole batch (host or parent domain, cookie-token name and value,
at most 16). Sign-out, an unavailable provider and quit remove only what Halo
wrote; pages the person signed in to keep their own sessions. A record outside
the credential directory names what was written (never values), the domains
and a salted digest of the person: the next start removes leftovers first, and
when a different person signs in, every cookie of those domains is cleared
before the new cookies are written, so no one inherits the previous person's
page sessions. Builds without the method do no browser work at all.

Only state is readable over HTTP. The feature flag travels in the desktop
preload or the existing remote config bootstrap response. Configured clients
subscribe to changes; remote clients reconcile once per authenticated socket.

`modelAccounts` names AI source types whose accounts come with the sign-in; an
account may also carry a `description`, a `signedOutDescription` and an `icon`
for its row, like a capability's.
Login lists receive those providers marked `organizationSignIn` and offer the
sign-in in their place. In Settings the sign-in sits among the AI model
accounts: a login option while signed out, then one card that also presents
the account marked `managedBy: 'organization'`, first among the accounts. Each
account declared with a `label` is listed on that card after the capabilities,
in the declared order: connected once it holds its own token, not connected
while its capability is ready but no exchange has succeeded, and otherwise as
its capability stands. Only not connected offers a retry, which asks the AI
sources manager to exchange once more and names a failure there; an expired
capability is signed in again from the card's own action. Nothing retries on a
timer. The account is the organization's and always carries the sign-in's
name from the build's configuration; its editor offers no name. The entry beside
Knowledge, its card title and the first-model offer use the optional `entryLabel`
in the client's interface language, falling back to the sign-in name. The selected
model's quota stays with the model. The AI sources
manager adds those accounts as their capabilities become ready, in place of
the personal accounts of their types, and logs the ones it issued out (removes
them, like any account's logout) when the sign-in ends; for each
it asks `issueModelAccountCredential`,
which issues a credential for the account's `audience` while its `capability`
is ready. That credential is returned to the caller only, never written to the
credential directory, and is capped at the capability's expiry; a restore in
progress is waited for briefly. The sign-in result never waits for these
accounts. An account declared with `directSignIn` is
passed to `beginSignIn` as an alternative; when the person picks it, the
attempt ends with `{ alternative }` (only an id the host offered), which is not
an organization sign-in. The renderer's sign-in store then runs that account's
own login in Halo's login window and reloads settings, as one in-flight run
shared by every caller. That login signs in the organization's model account
on its own (see the AI sources design), which outlasts the organization
sign-in's end, so the card counts it as signed in and offers Sign out, which
logs that account out like any account; while the organization is signed out it
also offers Sign in, whose either way of signing in lands on that same account,
its references kept and the credential it replaces revoked.

`enterpriseIdentity.mail` names the organization's mail servers and the
capability that brings the person's own mailbox; the state names that capability
(`mailCapability`) also when a sign-in does not include it, so the screens offer
setting mail up by hand rather than saying what is missing. The provider's optional
`mailbox()` returns its address, sign-in name, password and expiry, or null
when the address is not known for certain. It answers from memory; the host
waits at most 5 seconds and counts a late answer as a failed read. The host
reads it when the person or the ready capabilities change, validates every
field and keeps only the address and sign-in name, which the state shows; it
keeps them while the capability is merely expired, so a lapsed mailbox answers
"sign in again". A failed read is tried again at the next use; a null answer
is not, until the person or capability changes. Each mail connection asks the
provider again for the password and passes it to that connection only; the
password is never written to the email settings or to disk. When the mail
server refuses that password, the mailbox is marked `refused` and its password
is not handed out again until the person signs in interactively or asks to try
again ("reconnect"), so a failed login is not repeated on their account; they
can instead save the password their mail client uses for the mailbox. What
they are told then is one text for the settings row and the AI: the build's
`mail.refusal` (localized `description`, optional https `docs` link, carried to
the renderer in the state's `mailbox.refusal`, and to the AI through
`orgMailboxRefusalText()` in the app's language), or else Halo's generic
`DEFAULT_MAIL_REFUSAL_TEXT` (shared/types). An invalid `refusal` is dropped on
its own, keeping the mailbox. The refusal survives a restart: `enterprise-identity-mailbox.json`, outside the
credential directory, holds a digest of the person and the address (no
secret), and is dropped when another person signs in.
`apps/runtime/mail-accounts.ts` joins it with the person's own email settings
(the same address is one mailbox, theirs winning), and only for turns serving
the owner.
