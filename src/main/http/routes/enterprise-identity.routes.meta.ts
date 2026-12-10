import type { RouteModuleMeta } from './_meta-types'

export const MODULE: RouteModuleMeta = {
  file: 'enterprise-identity',
  routes: {
    'POST /api/enterprise-identity/state': { expose: 'internal' },
    'POST /api/enterprise-identity/sign-in': { expose: 'internal' },
    'POST /api/enterprise-identity/retry': { expose: 'internal' },
    'POST /api/enterprise-identity/sign-out': { expose: 'internal' },
    'POST /api/enterprise-identity/mailbox-save-password': { expose: 'internal' },
    'POST /api/enterprise-identity/mailbox-forget-password': { expose: 'internal' },
    'POST /api/enterprise-identity/mailbox-reconnect': { expose: 'internal' },
  },
}
