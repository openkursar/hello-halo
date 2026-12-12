# Halo reverse relay v1

The desktop initiates an outbound connection. The relay authenticates the browser through a gateway, serves the web client, and forwards API calls and WebSocket traffic to the selected desktop.

- [Desktop enrollment, authentication, tunnel frames and UI synchronization](../relay/PROTOCOL.md) is the canonical wire specification.
- [Browser device directory](../src/shared/remote-device-directory/PROTOCOL.md) defines discovery, listing and selection.
- [Deployment and compatibility](../relay/README.md#compatibility) explains which builds can connect and how to recover after an upgrade.

Pairing uses a persistent UUID and a one-time claim key. A device name is a display label, not an identifier or credential. Send the device token only in the desktop upgrade's Authorization header, never in the URL.
