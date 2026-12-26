# Halo reverse HTTP/2 v1

This first release requires matching Desktop, Relay and Web. There is no legacy tunnel negotiation, dual stack or trial-state import. Browser WebSocket is still an application protocol; it is not the Desktop transport.

## 1. Desktop control (HTTPS)

All operations are POST with `application/x-www-form-urlencoded`, at most 16 KiB. Send exactly one `version=1` in the body and a stable per-profile UUID v4 `deviceId`. Never follow redirects with credentials.

| Path | Additional request fields | Success |
| --- | --- | --- |
| `/desktop/code` | `hostname`, `productName`, optional `claimKey` | 200 JSON `code` (six digits), `claimKey` (64 hex), `expiresAt` (epoch ms), `ttlSeconds` (remaining seconds). A live reservation resumes only with its original device ID and claim key, without extending its deadline. Missing or incorrect proof returns 409 `pending` without changing the reservation. An enrolled device returns 409 `bound`. |
| `/desktop/claim` | `claimKey` | 200 JSON `deviceId`, `token` (64 hex). Single claim after browser pairing; 403 when unavailable. Persist a fresh random 32-byte `grantEpoch` with the token. |
| `/desktop/ticket` | `hostname`, `productName`; one `Authorization: Bearer <device token>` | 200 JSON `version:1`, `ticket` (64 hex), `port` (1–65535). Use only the configured control hostname. 401 invalidates the device credential; network errors and 5xx do not. |

The relay generates a random 32-byte claim key for each new reservation and retains only its digest. Desktop attempts to save the key privately with the exact control URL, device ID and deadline before displaying the code. If storage fails, pairing can continue in memory but restart recovery is unavailable. Stopping the client cancels polling and hides the code; the proof can resume the reservation on restart until its original expiry (at most five minutes). Without proof, retry after the pending reservation expires; never replace the device ID. If the browser paired during a restart, a desktop with a live proof can still claim once on `bound`. Discard the proof after claim or expiry. Never send it to the browser or log it.

The reference issuer stores ticket digests for 30 seconds. A newer issue supersedes earlier candidates. A proof consumes its ticket once; publication rechecks expiry, generation and enrollment. Never put a device token in a tunnel URL or session message.

## 2. Connection state machine

Desktop dials TCP and acts as TLS client, validating the certificate using the configured hostname or IP SAN. TLS 1.3, ALPN `h2`. **Relay is the HTTP/2 client**: it sends the connection preface and opens streams over that accepted socket. Desktop is the HTTP/2 server. `halo-ws:443` is a fixed logical authority, not a dial target. Ordinary HTTPS termination does not preserve these roles.

1. Within a 10 s activation budget Relay POSTs `/_halo/session` with JSON `{version:1,nonce,required:["http-stream","ws-connect"]}`. Nonce is fresh 32-byte hex. Desktop returns 200 JSON `{version:1,nonce,deviceId,ticket,grantEpoch,capabilities}` echoing the nonce and supporting both capabilities. Epoch is required, 64 hex. Control bodies are bounded to 16 KiB.
2. Relay validates proof via the injected authenticator. It POSTs `/_halo/activate` with `{version:1,sessionId,accepted}` (fresh 32-byte hex ID and accepted capabilities). Desktop replies 204. No business streams before activation. Reject invalid order, version, nonce or required capabilities; close rather than downgrade.
3. Before publishing, the reference manager persists any epoch change and revokes old grants. A failed save denies admission. Publish replaces the old generation. Late close only removes its own connection. Relay probes `POST /_halo/ping` every 25 s, expects 204 within 10 s. Desktop idle timeout is 90 s.
4. On disconnect discard streams and subscriptions. Desktop requests another ticket with jittered exponential delay (base 1 s, cap 30 s). Do not replay writes across generations. Reconcile uncertain results with a read. Tunnel loss does not stop local work.

## 3. Business streams

Each HTTP request is one stream. Only `/api/` on the fixed IPv4 loopback Remote Server port, methods GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS. Rebuild allowlisted request and response headers, preserve Range and validators, stream bytes with backpressure and propagate cancellation. Do not forward gateway identity, cookies or hop-by-hop headers. The Desktop bridge adds a loopback-only relay discriminator, not an end-user identity. Never buffer full business bodies as JSON or Base64. A truncated stream is an error, not a successful EOF.

Each application WebSocket uses one ordinary HTTP/2 CONNECT with fixed authority. On the outer CONNECT only, the reference Relay sets `X-Halo-Viewer` to the unpadded base64url UTF-8 authenticated account ID (up to 256 bytes) and `User-Agent` to the browser hint (up to 512 bytes). Both are optional and for local display only, never authentication. Do not copy browser-supplied identity headers. The inner HTTP/1.1 upgrade is restricted to `GET /ws`; the bridge reconstructs the local handshake. No arbitrary host, port, TCP destination or extended CONNECT negotiation. Browser messages are limited to 8 MiB. Relay uses 20 s pings, 75 s read and 15 s data write deadlines. Close 4001 denotes authorization loss; 1001/1013 can be transient.

Reference limits: 128 simultaneous candidate handshakes, 8192 total accepted connections, 32 active HTTP plus 32 queued up to 5 s and 8 WebSockets per connection, 2048 process business slots. Busy returns 503 before upgrade; transport failure can return 502 or abort an already-started response. These are resource guards, not measured capacity.

## 4. Browser reference extensions

The portable [directory v1](../src/shared/remote-device-directory/PROTOCOL.md) requires only same-origin `GET devices` and JSON `POST select`. The following are specific to the reference server:

- Gateway authentication covers every browser request. `POST /pairing` takes form `code`. `GET /api/relay/devices` lists the owner's bindings, independent of presence, selection and login. Official form `POST /api/relay/select` and `/unbind` (same directory base) require `deviceId` and `bindingId`. Selection requires online presence and returns 204; reselection of the same online binding is idempotent. A new selection gets a random route nonce. Unbinding removes grants and disconnects that enrollment.
- HTML carries the directory meta tag, `halo-binding` (route digest) and `halo-session` (document marker). Neither digest is a credential. `GET /api/relay/session` provides document status and optional watermark. Management HTML suppresses the session marker. After selection reload the document. Older pages must not silently target another device, even after switching back.
- Login is exactly `POST /api/remote/login` with `X-Halo-Binding` and the Desktop password in the JSON body. Relay checks the current generation after the response, stores the grant digest and issues an HttpOnly SameSite=Lax browser cookie (Secure on HTTPS), not a JS token. Grants expire after 30 days. A password change rotates the epoch even offline; a late 401 only revokes the affected grant.
- For protected API calls present the document marker as bearer or supported `token` query in addition to the cookies. Relay substitutes the real grant internally. Downloads require the Desktop's short-lived file ticket and matching `document` marker. Redact URL queries and ticket paths from logs.
- For each connection, POST `/api/relay/ws-ticket` with marker bearer. The JSON `ticket` expires in 30 seconds, is single-use, and is bound to the route and browser grant. Open `/ws?ticket=…`, then send the existing `auth` message with marker in `payload.token`. Relay substitutes the grant only on the selected Desktop stream. Reconnect with a new ticket and resubscribe after `auth:success`.
