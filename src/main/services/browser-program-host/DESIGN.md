# Browser program host

## Purpose and boundary

A program the AI runs in a session (through Bash or a terminal command) can
use that session's built-in browser: open and read pages, act on them, and
make requests that carry the browser's sign-in. It reaches the same browser
context as the session's AI Browser tools and the same pages, with one
difference: the cookie helper returns cookie values, HttpOnly ones included,
which the AI Browser tools never show.

The wire protocol is the WebCLI host protocol v1, as the WebCLI programs
built for a host speak it; this module and its tests are the description of
what Halo implements. Nothing here names a site or an organization. Two of the
state variables (see "State") keep names some programs read, for compatibility.

The module depends on `ai-browser`'s public surface (`BrowserContext`,
`browserContextOfServer`), `browser-view.service`, `browser-policy.service` and
`browser-host` (`withBrowserFrames`). `ai-browser` does not depend on it.

## Who gets it

`applyProgramHostEnvironment(env, mcpServers)` is called once the session's
MCP server set is final, right before the session starts
(`agent/session-host-env.ts`, from `agent/session-manager.ts`
`prepareCreationTools`), and returns what it set, which dsh, building its
children's environment itself, takes from there. It first removes
`WEBCLI_HOST_ENDPOINT` and `WEBCLI_HOST_TOKEN`, so a session never inherits
another one's or Halo's own. It sets them again only when the set includes an
AI Browser server and a program that needs the host is installed: the build
lists such command-line tools in `product.json` `cliTools.browserHost`, and at
least one of them is usable now (`cli-tools` `isCliToolUsable`, read from
memory). Until this process has prepared its tools (`isCliToolSnapshotPrepared`:
prepared, nothing to prepare, or failed and read back from the last state)
which tools are usable is not known, and a session keeps its environment for
its whole life, so a session created in that time is lent the host whenever
the build lists such a tool. Then it points them at that
server's browser context, together with the state directories programs built
for a host require (see "State"). A build that lists none, or a computer
without such a tool, starts no endpoint, creates no directory and lends
nothing. A session without the browser capability, because it was excluded,
filtered by a policy or never granted to a digital human, gets nothing either.
Each session gets the variables when it is created; a session that is reused
keeps the ones it has.

The token is no boundary against the person the session serves. Every
program runs as the owner's system user: a guest or colleague whose turn may
run any command acts as the owner, with the owner's organization sign-in
(the session variables and bound tools are withheld from such a turn, but
the system user can still reach what they protect) and, when the turn also
has the browser, with every site signed in to in Halo's browser. The real
control for someone else's turn is the "only these" command list.

## Endpoint and credentials

- One loopback HTTP server (`127.0.0.1`, random port, path `/webcli/v1`). It
  starts the first time a session needs it, never at app launch, and is unref'd.
- Each browser context gets one 256-bit token, stable while the context lives,
  so rebuilt sessions keep working. A released or destroyed context's token is
  refused and dropped, and its running requests are aborted.
- A request must be `POST /webcli/v1` with `content-type: application/json`, a
  `Host` of exactly `127.0.0.1:<port>`, no `Origin` and no `Sec-Fetch-Site`
  (pages can reach loopback too; this refuses DNS rebinding and cross-site
  posts), and a known bearer token.

## Requests

- `browser` runs one browser command (`browser.ts`: open, state, click, fill,
  eval, extract, screenshot…) on pages the context owns or binds by name.
- `adapter.prepare` declares the scope of one Adapter call: hosts, page hosts,
  whether it writes and whether the person confirmed it. `adapter.fetch`,
  `adapter.helper` and `adapter.page` then run within it: background requests
  through the browser session (`fetch.ts`), helpers such as cookies, storage,
  downloads and file inputs (`helpers.ts`), and page scripts on a page the host
  opens for the Adapter (`page.ts`). Adapter code runs in the program, or in an
  isolated world of the page, never in the main process.
- The host carries requests through, the way a page's own requests go; it
  does not judge the business protocol. Whoever holds the token can already
  drive the browser, so a declared scope is no security boundary and is not
  enforced on where requests or pages go. The boundaries are the token, the
  conversation's browser context and the browser policy
  (`isUrlAllowedByPolicy`), checked for every request, redirect hop and
  navigation.
- Background requests go out with the program's own headers (only those the
  network stack owns are dropped) and the browser's cookies; cookies the
  program names that the browser does not hold are sent beside them.
  Redirects are followed hop by hop as a browser would (303, and 301/302 after
  POST, become GET; at most 10 hops), and the answer reports the final `url`
  and `redirected`. Responses are size-limited and never return `Set-Cookie`.
- Pages may go wherever the policy allows, including a site's sign-in page. A
  page script runs only on one of the Adapter's own sites; when the site has
  sent the page elsewhere the call fails with `HOST_REDIRECTED`, naming where
  it went. A read whose page navigates while its script runs is run again on
  the new document (at most twice); a write is never run again.
- A write needs `confirmed`, which the program sets from its command
  arguments (`__confirmed`). This keeps a mislabelled or careless write from
  going out; it is not a person's approval, which the agent's own guidance
  asks for before it sets the flag. A read cannot use a mutating method.

## One call at a time

The protocol names no call, and every program in a session shares the token.
So the host serves one request at a time per browser context and keeps one
Adapter call (its scope) per context:

- A request that arrives while another is running gets `HOST_BUSY`.
- A call is known by the connections that carry it. Programs speaking the
  protocol send one request after another on a keep-alive connection, and a
  program's connection closes when it exits.
- `adapter.prepare` replaces the current call only when none of its
  connections is still open; otherwise it gets `HOST_BUSY`. An Adapter request
  on a new connection continues the current call when no other connection of
  that call is open (the program reconnected after an idle close); otherwise it
  gets `HOST_BUSY`. A second program can therefore never run under the first
  one's scope.
- A program that disconnects (it finished, was interrupted or was killed)
  aborts its running request; navigation and page work stop.
- Every request has a 60 s ceiling; navigation and page scripts have their own
  shorter limits. Nothing is retried.

## What the person sees

Each request marks the conversation's browser as operated
(`beginToolCall`/`endToolCall`), as the AI's own browser tools do. Adapter
requests act on pages the host opens for them; afterwards the page the AI was
on is brought back, so the AI's next browser step acts where it left off.
`browser` commands drive pages as the program asks, like the AI's tools.

## State

`storage-cache.ts` keeps session-storage values an Adapter asked to cache,
encrypted with `foundation/crypto-envelope`, in
`<halo dir>/browser-program-host/session-storage.json`.

A WebCLI build for a host refuses to start unless the host also names its
state directories, so alongside the endpoint and token every lending session
gets `WEWORKER_USER_ADAPTERS_DIR` and `WEBCLI_ADAPTERS_DIR` (user Adapters),
`WEWORKER_ADAPTER_DATA_DIR` (Adapter data) and `WEBCLI_HOST_STATE_DIR`
(provider state), all under `<halo dir>/browser-program-host/programs/`,
created on first use with owner-only permissions. They are shared by every
session of this Halo and never point at a separately installed copy's
`~/.webcli`. A session without the browser gets none of them from the host.
