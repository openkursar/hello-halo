# Halo Relay

`relayd` — the relay server that lets a browser reach a Halo desktop that has
no public inbound connectivity.

```
browser ──HTTPS──> front gateway ──> relayd ──tunnel (desktop dials out, WSS)──> Halo desktop
```

The desktop keeps a single outbound WebSocket to the relay; the relay maps
authenticated browser users to their paired desktop (device bindings) and
forwards HTTP/WS traffic both ways. Full wire format: [PROTOCOL.md](PROTOCOL.md).

**Self-hosted UI**: the relay mirrors each desktop's renderer build (see
PROTOCOL.md "UI hosting") and serves pages from that cache; only `/api/*`
and WebSockets ride the tunnel. A desktop on an older client without the
UI endpoints simply falls back to full tunneling.

## When you need it

- You want to reach your home/office desktop Halo from a phone or another
  machine, and the desktop sits behind NAT without a public address.
- You already front internal tools with an SSO gateway and want Halo remote
  access to reuse that identity layer.

## Identity model

The relay never does its own login. It trusts identity assertions from the
front gateway, in two layers:

1. **Network trust** (`RELAY_TRUSTED_IPS`): only requests whose direct peer
   is a listed gateway IP are accepted. `X-Forwarded-For` is never used for
   access decisions.
2. **Identity** (`auth.AuthProvider`): extracts the user ID from each
   request. Ships with a generic `Header` provider (reads a
   gateway-injected header, default `X-Remote-User`). Deployments with a
   proprietary scheme implement the one-method interface in their own build
   and pass it to `relay.New` — the relay core stays scheme-agnostic.

## Build & run

```sh
cd relay
go build ./cmd/relayd

# dev loop (no gateway needed): identity via /dev/enter?user=you
RELAY_TRUSTED_IPS=127.0.0.1 ./relayd dev

# production, behind a gateway that injects X-Remote-User
RELAY_TRUSTED_IPS=<gateway-ip> RELAY_ADDR=:8787 ./relayd
```

Configuration is environment-only:

| Variable | Default | Meaning |
|---|---|---|
| `RELAY_ADDR` | `:8787` | browser-leg listen address (behind the gateway) |
| `RELAY_DESKTOP_ADDR` | `127.0.0.1:8788` | desktop-leg listen address |
| `RELAY_TRUSTED_IPS` | — (required outside dev) | comma-separated direct-peer IPs allowed to talk to the browser leg |
| `RELAY_AUTH_HEADER` | `X-Remote-User` | header carrying the user ID |
| `RELAY_STATE_FILE` | `data/bindings.json` | persistent user→device bindings |
| `RELAY_MAX_USERS` | `16` | binding cap |
| `RELAY_UI_CACHE` | `data/ui-cache` | directory mirroring each desktop's renderer build so the relay serves the UI itself (empty string disables: every page is tunneled, the v1 behavior) |
| `RELAY_AUDIT_DIR` | `logs` | JSONL audit log directory (who connected which device, when, from where) |
| `RELAY_TELEMETRY_ENDPOINT` / `RELAY_TELEMETRY_API_KEY` | empty = disabled | optional Halo telemetry backend |

## Layout

```
relay/
├── cmd/relayd/     server binary (prod + dev modes)
├── auth/           AuthProvider interface + generic providers
├── authz/          trusted-peer ACL for the browser leg
├── binding/        persistent user→device pairings, pairing codes, tokens
├── protocol/       tunnel wire frames (see PROTOCOL.md)
├── relay/          HTTP server: gate pages, device directory, proxying
├── telemetry/      optional person/binding/availability events
└── tunnel/         desktop-leg WebSocket hub
```

`go test ./...` covers the tunnel hub, binding store, relay server (proxying,
pairing, device directory, watermark) and audit log.

## Security notes

- Device tokens are stored hashed and compared constant-time; the token
  never transits the browser leg.
- Pairing codes are 6-digit, single-use and expire; a binding belongs to
  exactly one user.
- Responses the relay serves itself (gate/manage pages) carry a tiled
  watermark with the authenticated user ID.
