/** Explicit paths only: importing this entry must not load Electron or desktop configuration. */
export { createDatabaseManager } from './database-manager'
export { SchemaAheadError, isSchemaAheadError } from './schema-guard'
export type { DatabaseManager, Migration } from './types'
