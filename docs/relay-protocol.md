# Halo Reverse-Relay Protocol v1

An open wire protocol that lets a desktop app behind NAT/firewall be reached
from any browser, via a relay server. Halo ships the client side (opt-in,
config-file-only `relay{}` section); **anyone can implement the server side**
— the reference implementation is `halo-relay`, and deployments are free to
substitute their own (corporate gateway, cloud instance, self-hosted box).
The protocol is transport- and vendor-neutral: nothing in it assumes a
particular identity provider, proxy or client platform.

```
browser ── plain HTTP/WS ──> relay server ── framed WS (this spec) ──> desktop (Halo relay client)
                                  │                                          │
                                  │ token registry, pairing codes            ▼
                                  └──────────────────────────────  127.0.0.1:<port> (local Halo HTTP/WS server)
```

The desktop dials **out** to the relay; the relay forwards browser requests
through that connection. The local Halo server needs no public port and no
knowledge of the relay beyond this spec.

## Conventions

- Transport: one WebSocket per desktop ("desktop leg").
- Framing: JSON text frames. Binary payloads (HTTP bodies, WS data) are
  base64-encoded in the `b64` field. Every frame has `t` (type) and `v`
  (protocol version, currently `1`).
- All endpoints below are relative to the relay base URL configured on the
  desktop.

## Pairing and the device token

First run has no token:

1. Desktop `POST /desktop/code` (form: `slug`). Response: `{code, taken}` —
   a 6-digit pairing code (valid 10 minutes) and whether the slug is already
   enrolled (`taken: true` → desktop auto-renames `slug-2`, …).
2. Desktop displays the code. The human enters it on the relay's browser
   pairing page (UI is implementation-defined; the reference server exposes
   `POST /pairing`).
3. On confirmation the relay mints a device token. Desktop redeems it once
   via `POST /desktop/claim` (form: `slug`, `code`) → `{token}`.
4. Desktop stores the token (Halo keeps it envelope-encrypted at rest) and
   connects. Tokens are bearer credentials — the relay stores only a hash
   and compares constant-time.

`slug` is a human-readable device name chosen by the desktop (default: OS
hostname, lowercased). It only needs to be unique per relay.

## Connection lifecycle

1. Desktop dials `wss://<relay>/desktop/ws?slug=<slug>&token=<deviceToken>`.
2. Relay validates the token. Failure: `{"t":"err","v":1,"code":"AUTH"}`
   then close.
3. Relay registers `slug -> socket`. If another socket holds the slug, the
   old one is evicted (newest wins — a desktop reconnecting behind a stale
   NAT entry must reclaim its tunnel).
4. Both sides ping every 30 s; 90 s without any frame = dead, closed.
5. On reconnect, in-flight request ids from the old socket are discarded
   with a `503` to the browser.

## Bridge identity headers

When forwarding, the relay adds two headers so the desktop can show *who is
connected*:

| Header | Meaning |
|---|---|
| `X-Halo-Remote-User` | End-user identity the relay authenticated for this browser session. Opaque string; the desktop only displays it. |
| `X-Halo-Client-IP` | The browser's real source address. |

Desktops must honor these headers **only from loopback connections** (the
relay client dials the local server from `127.0.0.1`); a LAN peer could
otherwise forge them. The headers are advisory/display-only — never an
authorization decision.

## Frames (relay → desktop)

### `req` — forward an HTTP request

```json
{
  "t": "req", "v": 1,
  "id": "r17",                    // request id, unique per socket, relay-assigned
  "m": "GET",                     // method
  "p": "/api/remote/status",      // path + query, no scheme/host
  "h": {"Authorization": "..."},  // request headers (hop-by-hop stripped)
                                   // + bridge identity headers (see above)
  "b64": "..."                    // request body, base64; "" when none
}
```

### `wsc` — a tunneled WebSocket connected

```json
{ "t": "wsc", "v": 1, "cid": "c3" }
```

### `wsdata` / `wsclose` — WS data / close, browser → desktop

```json
{ "t": "wsdata", "v": 1, "cid": "c3", "b64": "..." }
{ "t": "wsclose", "v": 1, "cid": "c3" }
```

## Frames (desktop → relay)

### `res` — HTTP response for a pending `req`

```json
{
  "t": "res", "v": 1, "id": "r17",
  "s": 200,                        // status
  "h": {"Content-Type": "..."},    // response headers (hop-by-hop stripped)
  "b64": "..."                     // body, base64; "" when empty
}
```

### `wsopen` — desktop accepted the tunneled WS

```json
{ "t": "wsopen", "v": 1, "cid": "c3" }
```

### `wsdata` / `wsclose` — WS data / close, desktop → browser

```json
{ "t": "wsdata", "v": 1, "cid": "c3", "b64": "..." }
{ "t": "wsclose", "v": 1, "cid": "c3", "code": 1000 }
```

### `err` — the desktop could not serve a request

```json
{ "t": "err", "v": 1, "id": "r17", "code": "DIAL", "msg": "connection refused" }
```

The relay maps this to HTTP 502 for the browser. Codes: `DIAL` (desktop
could not reach its local server), `TIMEOUT`, `SHUT` (relay shutting down).

## Limits (v1)

- Max frame size 8 MB (JSON + base64 overhead included); larger HTTP bodies
  are out of scope for v1.
- Max 16 in-flight `req` per socket; excess is answered with `err`.
- Max 8 concurrent tunneled WebSockets per socket.
- WS bridging forwards only a subset of headers: `Cookie`,
  `Authorization`, `User-Agent`, `Sec-WebSocket-Protocol`, and the bridge
  identity headers. HTTP `req` forwarding passes headers through
  (hop-by-hop stripped).

## What the relay MAY add on top

Rate limiting, audit logging, path prefixing, its own user authentication
in front of pairing — all belong to the server implementation and are
invisible to the protocol. Halo's client works against any conforming
server.

What the relay MUST NOT do: execute anything in the app's origin. The only
byte-level change allowed on tunneled HTML documents is inserting the inert
`halo-device-directory-v1` meta tag (see the browser-facing device
directory below) — data, not code. Scripts, watermarks and other live
content are never injected into tunnel responses: injected JS runs inside
the app's origin and could drive the user's session and, through it, the
desktop. Relay-owned pages (pairing, offline, manage) may of course run
their own scripts.

## Related: the browser-facing device directory

This wire protocol is the **desktop leg** (relay ↔ desktop). The
**browser leg** (how a web page lists and switches devices) is a separate,
independent contract: `src/shared/remote-device-directory/PROTOCOL.md`
(two same-origin JSON operations plus a discovery meta tag). A relay that
also wants to serve the web device-listing UI implements that; a relay
that only routes traffic does not need it.
