# Halo Relay Protocol v1

Reverse-tunnel protocol between the desktop relay-client and the relay
server. The phone browser talks plain HTTP/WebSocket to the relay through
a front gateway; the relay wraps it into these frames and forwards it over the
desktop's outbound WebSocket connection to `127.0.0.1:<port>` (Halo
Remote Access).

Framing: JSON text frames. Binary payloads (HTTP bodies, WS data) are
base64-encoded in the `b64` field. Every frame has a `t` (type) and `v`
(protocol version, currently 1).

## Connection lifecycle

1. Desktop dials the relay WS endpoint
   `wss://<relay>/desktop/ws?slug=<slug>&token=<deviceToken>`.
   First run (no token yet): `POST /desktop/code` (form: slug) returns a
   6-digit code the desktop displays; the phone user enters it on the
   pairing page (`POST /pairing` on the browser leg). The desktop then
   redeems the minted token once via `POST /desktop/claim` (form: slug,
   code) and proceeds to step 1. `/desktop/code` also returns `taken` so a
   first-time desktop can auto-rename (hostname-2, …) instead of stealing
   an enrolled slug.
2. Server validates token (constant-time compare against stored hash).
   Failure: server sends `{"t":"err","v":1,"code":"AUTH"}` then closes.
3. Server registers `slug -> socket`. If another socket already holds the
   slug, the old one is evicted (newest wins — a desktop reconnecting
   behind a stale NAT entry must reclaim its tunnel).
4. Both sides ping every 30s. 90s without any frame = dead, closed.
5. On reconnect the desktop re-registers; in-flight request ids from the
   old socket are discarded with a `503` response to the browser.

## Frames (server -> desktop)

### req — forward an HTTP request to the desktop Halo

```json
{
  "t": "req", "v": 1,
  "id": "r17",                  // request id, unique per socket, server-assigned
  "m": "GET",                   // method
  "p": "/api/remote/status",    // path + query, no scheme/host
  "h": {"Authorization": "..."},// request headers (hop-by-hop headers stripped)
                                 // + X-Halo-Remote-User / X-Halo-Client-IP added
                                 // by the relay (identity for the desktop's
                                 // connected-devices display)
  "b64": "...",                 // request body, base64; "" when none
}
```

### wsc — a browser WebSocket connected through the tunnel

```json
{ "t": "wsc", "v": 1, "cid": "c3" }        // cid: connection id, server-assigned
```

### wsdata — browser WS data bound for the desktop

```json
{ "t": "wsdata", "v": 1, "cid": "c3", "b64": "..." }
```

### wsclose — browser WS closed

```json
{ "t": "wsclose", "v": 1, "cid": "c3" }
```

## Frames (desktop -> server)

### res — HTTP response for a pending req

```json
{
  "t": "res", "v": 1,
  "id": "r17",
  "s": 200,                     // status code
  "h": {"Content-Type": "..."}, // response headers (hop-by-hop stripped)
  "b64": "..."                  // response body, base64; "" when empty
}
```

### wsopen — desktop accepted the tunneled WS, reporting its subprotocol

```json
{ "t": "wsopen", "v": 1, "cid": "c3" }
```

### wsdata — desktop Halo WS data bound for the browser

```json
{ "t": "wsdata", "v": 1, "cid": "c3", "b64": "..." }
```

### wsclose — desktop side of the tunneled WS closed

```json
{ "t": "wsclose", "v": 1, "cid": "c3", "code": 1000 }
```

### err — request-level failure (desktop could not serve the request)

```json
{ "t": "err", "v": 1, "id": "r17", "code": "DIAL", "msg": "connection refused" }
```
Server maps it to HTTP 502 for the browser. Codes: `DIAL` (desktop could
not reach local Halo), `TIMEOUT`, `SHUT` (relay shutting down).

## Limits

- Max frame size 8 MB (JSON + base64 overhead included). Larger HTTP
  bodies are out of scope for v1 (large binary uploads are not tunnel-safe yet).
- Max 96 in-flight `req` per socket, **symmetric on both sides**; requests
  beyond the cap queue on each side instead of failing (an SPA first load
  fires dozens of parallel chunk fetches — an instant 502 breaks the page).
  Waiters queued on a socket that dies are drained together with it; the
  next connection starts from a full budget.
- Max 8 concurrent tunneled WebSockets per socket.
- Text-only frames; the WS connection itself runs over TLS (wss) when the
  relay is exposed, plain ws only on the intranet leg.

## UI hosting (relay-served renderer build)

To keep the browser leg fast and independent of tunnel latency, the relay
MAY serve Halo's renderer build (the SPA shell and its static assets) from
a local mirror instead of proxying every document. Only `/api/*` requests
and WebSocket upgrades always ride the tunnel.

The desktop exposes two read-only endpoints on its loopback HTTP surface,
which the relay reaches through ordinary `req`/`res` frames — no new frame
types:

- `GET /api/remote/ui/manifest` →
  `{ "success": true, "data": { "version": "<16-hex digest of file digests>",
  "files": [ { "path": "index.html", "size": 1234, "sha256": "…" }, … ] } }`
- `GET /api/remote/ui/asset?path=<manifest path>` → the raw file bytes.

Both are public on the desktop (the same bytes the remote static surface
already serves; no session data). Sync policy for v1: on the first
non-`/api` browser request after tunnel startup (at most once per
recheck interval per device), the relay pulls the manifest; if `version`
differs from the mirrored one it re-downloads the whole build (a few MB),
verifying each file's SHA-256 before installing it atomically. Requests
are served from the mirror only once a fully verified build is installed;
otherwise they fall back to plain tunneling.
