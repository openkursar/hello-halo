/** Request credentials belong to their original HTTP origin, even when a gateway redirects. */
export const ORIGIN_BOUND_HEADERS: readonly string[] = [
  'authorization', 'proxy-authorization', 'cookie', 'api-key', 'apikey', 'x-api-key',
  'x-goog-api-key', 'x-auth-token', 'copilot-session-token', 'x-opencode-session',
  'x-claude-code-session-id', 'session_id',
]

/** Diagnostic fields and URL parameters use the same names, including camelCase and underscore variants. */
const CREDENTIAL_FIELD_NAMES: readonly string[] = [
  ...ORIGIN_BOUND_HEADERS, 'set-cookie', 'access-token', 'auth-token', 'refresh-token', 'token',
  'key', 'secret', 'client-secret', 'password', 'passwd', 'pwd', 'sig', 'signature',
  'x-amz-signature', 'x-amz-credential',
]

export const CREDENTIAL_FIELD_PATTERN = CREDENTIAL_FIELD_NAMES.map(name => name.replaceAll('-', '[-_]?')).join('|')
const credentialField = new RegExp(`^(?:${CREDENTIAL_FIELD_PATTERN})$`, 'i')

export function isCredentialField(name: string): boolean {
  return credentialField.test(name)
}
