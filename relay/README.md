# Halo Relay

A browser can open the Web application, add a computer and see its status when every Desktop is offline. Only business traffic goes to a selected Desktop. No renderer mirror, browser-side device secret or general-purpose network proxy is involved.

## Boundaries

| Deployment | Components |
| --- | --- |
| Direct | Desktop Remote Server serves LAN HTTP and WebSocket. A Cloudflare provider can expose it independently. |
| Halo tunnel only | Supply your own control/identity service and `tunnel.Authenticate` to `tunnel.Accept`. Publish the accepted generation into your own trusted routing table, run `Watch`, and remove only that generation on exit. You still need a compatible Desktop control API. |
| Directory only | Publish the [two-operation directory](../src/shared/remote-device-directory/PROTOCOL.md) with a trusted same-origin router. No Halo tunnel, enrollment API or official cookies required. |
| Reference deployment | `cmd/relayd` composes `relay`, `binding`, `device`, `web` and `tunnel` in one process and Go module. `auth` and `authz` are deployment seams. |

`device` builds snapshots from binding records plus a presence lookup. `binding` owns persistence, grants and revocation. `web` reads a verified local package. `tunnel` handles streams and generation lifetime without importing the directory. `relay` wires browser, enrollment and admission handlers. See [protocol v1](PROTOCOL.md).

## Build and verify

Use the repository's Node dependencies, a current Electron with `performServerHandshake`, and Go 1.24+.

```sh
# From the repository root
npm run build:web
cd relay
go build -o relayd ./cmd/relayd
HALO_TEST_WEB="$(cd ../dist-web && pwd)" go test -count=1 ./...
# For full interop also export ELECTRON as the absolute executable path
# and HALO_TEST_WEB as the absolute dist-web path in the host OS format.
go test -tags e2e -count=1 ./...
go vet -tags e2e ./...
```

For [browser acceptance](../tests/acceptance/catalog/remote/relay-browser.yaml), use the [acceptance runner](../docs/acceptance-ci.md) from the repository root with `--profile regression --module remote`. Install both Edge and Chrome. Set `RELAYD` to the absolute path of the test executable, `TEST_CERT` and `TEST_KEY` to temporary loopback PEM files (IP SAN `127.0.0.1`), and `TEST_CA` to the issuing test CA certificate. `HALO_TEST_WEB` defaults to `dist-web/`.

- [Browser UI scenarios](../tests/e2e/specs/acceptance-relay.spec.ts) exercise the directory, pairing, login, recovery and switching with a dev identity and synthetic business handlers.
- [Chat switching](../tests/e2e/specs/acceptance-relay-chat.spec.ts) requires the built application and Halo SDK. It uses two isolated Electron desktops, native TLS and a scripted model to check conversation continuity and separation across A → B → A. Neither suite verifies a production gateway or packaged installation.

## Deployment contract

Ship `relayd` and the complete `dist-web/` as sibling `web/` in one checksummed release. Verify provenance separately. Never update individual assets in place. Switch entire version directories during a maintenance window; restore the matching Desktop, server, Web and compatible state together on rollback. Preserve revocations. This is a first release, not an upgrade of a trial tunnel or state file.

| Setting | Meaning |
| --- | --- |
| `RELAY_ADDR` | Browser HTTP upstream, default `127.0.0.1:8787`. Protect the whole origin including assets and upgrades. |
| `RELAY_TRUSTED_IPS`, `RELAY_AUTH_HEADER`, `RELAY_NG_SIGN` | Trusted immediate peers (required outside dev), authenticated user header and optional additional check. Strip client-supplied identity and forwarding headers before setting trusted values. Preserve external Host and scheme (`X-Forwarded-Proto`); strip any external prefix and set `X-Forwarded-Prefix`. |
| `RELAY_DESKTOP_ADDR` | Desktop control listener, default `127.0.0.1:8788`. Expose only the three control paths over HTTPS. Do not send browser login challenges here. |
| `RELAY_DESKTOP_TLS` | `true` enables native TLS 1.3 with the tunnel certificate and key. Empty or `false` requires trusted upstream HTTPS termination. Other values fail startup. |
| `RELAY_TUNNEL_ADDR`, `RELAY_TUNNEL_PORT` | Required dedicated bind address with port, and reachable external TLS port on the control host. Direct or TCP passthrough, **not** ordinary HTTP reverse proxying. |
| `RELAY_TUNNEL_CERT`, `RELAY_TUNNEL_KEY` | Required TLS certificate chain and private key paths. Verify DNS/IP SAN and Desktop trust. Missing configuration or a bad key pair stops startup. |
| `RELAY_WEB_DIR` | Defaults to `web`. Manifest v1 covers index and assets by SHA-256. Missing or invalid bundle gives a minimal embedded 503 page, not Desktop fallback. |
| `RELAY_WATERMARK` | Off by default. Set to `1` to show the authenticated user's watermark on Relay pages in the standalone Web build. Without the opt-in marker the Web app makes no watermark request. Desktop and Capacitor builds omit the overlay. |
| `RELAY_STATE_FILE`, `RELAY_MAX_USERS` | Private single-writer file `data/bindings-h2.json`; default user cap 16, not device capacity. Plan explicitly before rollout. |
| `RELAY_AUDIT_DIR`, `RELAY_TELEMETRY_ENDPOINT`, `RELAY_TELEMETRY_API_KEY` | Restricted audit directory; optional reporting. Never log tokens, query strings, cookies or control bodies. |

Use a dedicated browser origin. Terminate browser HTTPS at a trusted frontend. Use native control TLS or a trusted frontend; protect cleartext upstream links and block direct access. Distributions may set `"relayTrust": { "serverUrl": "https://relay.example.org" }` in product.json to use runtime and operating-system roots for both Desktop control and reverse TLS. Both listeners must present a valid certificate chain matching the endpoint host. To restrict trust to a dedicated root, add `caPem` with one self-signed PEM CA certificate (never its private key). An empty or invalid value fails closed. Neither mode changes global trust. A conflicting saved endpoint is rejected; do not copy device credentials to a new endpoint. `relayd dev` is for isolated loopback tests only. `relay.serverUrl` is the Desktop HTTPS control base. `tunnelProvider: halo` never falls back to Cloudflare; `security.tunnelSafe` disables tunneling regardless of provider. Keep native mobile credentials separate.
