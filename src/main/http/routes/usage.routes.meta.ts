import type { RouteModuleMeta } from './_meta-types'

export const MODULE: RouteModuleMeta = {
  file: 'usage',
  routes: {
    'POST /api/usage/get-summary': { expose: 'internal' },
    'POST /api/usage/get-breakdown': { expose: 'internal' },
    'POST /api/usage/get-trend': { expose: 'internal' },
    'POST /api/usage/get-tools': { expose: 'internal' },
    'POST /api/usage/get-input-sources': { expose: 'internal' },
    'POST /api/usage/get-fact-list': { expose: 'internal' },
    'POST /api/usage/get-activities': { expose: 'internal' },
    'POST /api/usage/get-work': { expose: 'internal' },
    'POST /api/usage/get-work-activities': { expose: 'internal' },
    'POST /api/usage/get-review': { expose: 'internal' },
    'POST /api/usage/get-run-summary': { expose: 'internal' },
    'POST /api/usage/get-activity-detail': { expose: 'internal' },
    'POST /api/usage/get-anomalies': { expose: 'internal' },
    'POST /api/usage/get-message-usage': { expose: 'internal' },
    'POST /api/usage/get-status': { expose: 'internal' },
    'POST /api/usage/export-csv': { expose: 'internal' },
    'POST /api/usage/export-ticket': { expose: 'internal' },
    'GET /api/usage/export-file': { expose: 'internal' },
  },
}
