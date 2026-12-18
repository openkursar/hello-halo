# Halo Remote Device Directory Protocol v1

An open, vendor-neutral HTTP contract that lets a web client discover and
switch between the desktop devices reachable through **any** remote-access
provider (reverse-tunnel relay, gateway, proxy — the transport is not this
protocol's concern).

Halo ships the client side; anyone can implement the provider side. The
reference provider is the halo-relay server, but nothing below assumes it:
v1 is exactly two operations, both same-origin, both JSON.

## Discovery

The page served to the browser declares the directory with a meta tag:

```html
<meta name="halo-device-directory-v1" content="./api/relay/">
```

- `content` is resolved **relative to the page URL** (so a reverse-proxy
  path prefix is preserved; `new URL(content, document.baseURI)`).
- No tag → no directory. The client renders no device entry point and
  performs no probing — a plain direct/Android web session is unaffected.
- A provider that wants to serve the tag injects it into the HTML document
  it serves. Injection is the provider's choice, not the client's.

## GET `<directory>devices` — list devices

Response `200`:

```json
{
  "currentDeviceId": "desktop-a",
  "devices": [
    { "id": "desktop-a", "name": "desktop-a", "online": true },
    { "id": "desktop-b",   "name": "desktop-b",   "online": false }
  ]
}
```

- `currentDeviceId` — which device this browser session is routed to now.
  May be `null` when nothing is selected yet (the provider shows its own
  entry page in that case; the client just renders the list).
- `devices[].online` — whether the device's tunnel is currently connected.
  Offline devices may be listed but are not selectable.
- Account management, pairing and unbinding are **provider concerns** and
  are out of scope for v1. A conforming provider needs neither to serve
  this endpoint.

Authentication: whatever the provider already applies to the browser
session (cookies are sent — the client uses `credentials: 'same-origin'`).

## POST `<directory>select` — switch device

Request body (JSON):

```json
{ "deviceId": "desktop-b" }
```

- `204` — the browser session is now routed to the device. The client
  reloads the page; the next full load runs against the new device.
- Explicit rejection leaves the previous selection unchanged. Only a direct
  `204` confirms success. A timeout, redirect, unexpected response or lost
  connection is ambiguous: freeze mutations, fetch the directory again and
  reconcile the selection before retrying. Do not replay a POST automatically.

Only these two same-origin operations are required. Enrollment, session
probes, `bindingId`, browser grants, socket tickets and the tunnel are
reference implementation extensions, not provider requirements. A directory
alone does not opt the client into the official credential model.

Selecting the already-current device is a no-op that also answers `204`.

## Versioning

`v1` is pinned by the meta tag name. A future incompatible version gets a
new tag name (`halo-device-directory-v2`); a client that does not
recognize any tag stays in plain web mode.
