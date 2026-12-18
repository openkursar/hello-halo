/**
 * Narrow port for relay browser-session tokens, implemented by the remote
 * service. The HTTP layer must not import the relay client directly — the
 * remote service already depends on HTTP (server, websocket), so a reverse
 * import would create a cycle. The remote side registers its implementation
 * at assembly time; until then every relay session is invalid and login
 * answers 503, matching the "relay disconnected" state.
 */
export interface RelaySessionCrypto {
  issue(password: string): string | undefined
  valid(value: string, password: string | null): boolean
}

let crypto: RelaySessionCrypto | undefined

export function setRelaySessionCrypto(impl: RelaySessionCrypto | undefined): void {
  crypto = impl
}

export function relaySessionIssue(password: string): string | undefined {
  return crypto?.issue(password)
}

export function relaySessionValid(value: string, password: string | null): boolean {
  return crypto ? crypto.valid(value, password) : false
}
