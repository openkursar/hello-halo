/**
 * Narrow port for one-shot relay viewer registrations, implemented by the
 * remote service. HTTP must not import the relay client (cycle); the remote
 * side registers its registry at assembly time. Without a registry no
 * connection can claim a viewer identity, so a plain loopback request never
 * gains a display account it was not granted.
 */
export interface RelayViewer {
  account?: string
  agent: string
}

export interface RelayViewerSource {
  take(ref: string): RelayViewer | undefined
}

let source: RelayViewerSource | undefined

export function setRelayViewerSource(impl: RelayViewerSource | undefined): void {
  source = impl
}

export function takeRelayViewer(ref: string): RelayViewer | undefined {
  return source?.take(ref)
}
