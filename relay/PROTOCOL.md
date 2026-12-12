# Halo Relay — desktop enrollment and tunnel frames

Reverse-tunnel protocol between the desktop relay-client and the relay
server. The phone browser talks plain HTTP/WebSocket to the relay through
a front gateway; the relay wraps it into these frames and forwards it over the
desktop's outbound WebSocket connection to `127.0.0.1:<port>` (Halo
Remote Access).

Framing: JSON text frames. Binary payloads (HTTP bodies, WS data) are
base64-encoded in the `b64` field. Every frame has a `t` (type) and `v`
(protocol version, currently 1).

On access-code change, the current desktop sends `{"t":"revokeBrowsers","v":1}` before closing its remote-control sockets. The relay clears browser grants only for this enrollment, not the device binding. A tunneled `wsclose` 4001 invalidates that socket's grant and returns the browser to device management. A temporary authentication lock closes the socket with 1013; neither this nor a transport failure revokes the grant. A protected desktop HTTP 401 revokes only the requesting session, without clearing a newer login's cookie.

## Connection lifecycle

1. Persist a UUID v4 per application data directory. For initial pairing,
   `POST /desktop/code` with form fields `version=1`, `deviceId`, `hostname`,
   `productName`. A 409 means `pending` (retry after expiry) or `bound`
   (do not overwrite). Show only the six-digit `code` for five minutes.
   The signed-in browser posts that code to `/pairing`. The `error` field
   distinguishes `invalid_code` (403) from `capacity` or `unavailable` (503).
   The desktop alone
   posts `version=1`, `deviceId` and the private `claimKey` to `/desktop/claim`
   to obtain `token` once. Never log either secret. Unbinding cancels claims.
2. Connect to `/desktop/ws` over WSS with the same four query fields as
   `/desktop/code` and `Authorization: Bearer <deviceToken>`. Invalid tokens
   receive HTTP 401. Only authenticated reconnects can change the display label.
3. Server registers `deviceId -> socket`. If another socket already holds the
   same binding, the old one is evicted (newest wins — a desktop reconnecting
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

Treat the renderer build as public: do not bundle credentials or user data.
The relay checks the manifest on demand, normally at most once every six
hours per device. An identical build may be reused from another device.
Downloaded files are checked against their SHA-256 digests before the build
is installed. If no mirror can be served, the relay reports the UI as
unavailable rather than forwarding the desktop's direct-login page.
