const scope = `day TEXT NOT NULL, work_kind TEXT NOT NULL, app_dim INTEGER NOT NULL,
  team_dim INTEGER NOT NULL, workspace_dim INTEGER NOT NULL`
const inputScope = `${scope}, model_dim INTEGER NOT NULL, basis TEXT NOT NULL, estimator INTEGER NOT NULL`
const inputKey = 'day, work_kind, app_dim, team_dim, workspace_dim, model_dim, basis, estimator'

// These are original accounting records. Unlike p_* tables, none can be recreated by replaying the remaining facts.
export const createRetentionSchema = `
  ALTER TABLE fact ADD COLUMN source_run TEXT;
  ALTER TABLE fact ADD COLUMN source_seq INTEGER;
  CREATE INDEX fact_receipt ON fact(request_id) WHERE request_id IS NOT NULL;
  CREATE INDEX fact_source ON fact(source_run, source_seq) WHERE source_run IS NOT NULL;
  CREATE TABLE archive_tokens (
    activity_id TEXT NOT NULL, ${scope}, model_dim INTEGER NOT NULL, occurred_at INTEGER NOT NULL,
    total INTEGER NOT NULL, estimated INTEGER NOT NULL, complete INTEGER NOT NULL, partial INTEGER NOT NULL,
    missing INTEGER NOT NULL, attempts INTEGER NOT NULL, retries INTEGER NOT NULL, failed INTEGER NOT NULL,
    UNIQUE(activity_id, model_dim, day, work_kind, app_dim, team_dim, workspace_dim)
  );
  CREATE TABLE archive_call (
    activity_id TEXT NOT NULL, ${scope}, model_dim INTEGER NOT NULL, occurred_at INTEGER NOT NULL,
    category TEXT NOT NULL, key TEXT NOT NULL, name TEXT, server TEXT NOT NULL, scope TEXT, bucket INTEGER NOT NULL,
    calls INTEGER NOT NULL, succeeded INTEGER NOT NULL, failed INTEGER NOT NULL, rejected INTEGER NOT NULL,
    cancelled INTEGER NOT NULL, unfinished INTEGER NOT NULL, commands INTEGER NOT NULL, agent_tools INTEGER NOT NULL,
    UNIQUE(activity_id, day, work_kind, app_dim, team_dim, workspace_dim, model_dim, category, key, server, bucket)
  );
  CREATE TABLE archive_input_profile (
    ${inputScope}, profiles INTEGER NOT NULL, missing INTEGER NOT NULL, unclassified INTEGER NOT NULL, PRIMARY KEY(${inputKey})
  ) WITHOUT ROWID;
  CREATE TABLE archive_input_category (
    ${inputScope}, category TEXT NOT NULL, tokens INTEGER NOT NULL, PRIMARY KEY(${inputKey}, category)
  ) WITHOUT ROWID;
  CREATE TABLE archive_input_source (
    ${inputScope}, category TEXT NOT NULL, ref TEXT NOT NULL, carried INTEGER NOT NULL,
    repeated INTEGER NOT NULL, first INTEGER NOT NULL, unknown INTEGER NOT NULL,
    PRIMARY KEY(${inputKey}, category, ref)
  ) WITHOUT ROWID;
  CREATE TABLE archive_input_produced (
    ${scope}, model_dim INTEGER NOT NULL, ref TEXT NOT NULL, category TEXT NOT NULL, produced INTEGER NOT NULL,
    PRIMARY KEY(day, work_kind, app_dim, team_dim, workspace_dim, model_dim, ref)
  ) WITHOUT ROWID;
  CREATE TABLE archive_segment (segment_id TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TABLE archive_input_name (ref TEXT PRIMARY KEY, name TEXT NOT NULL);
  CREATE TABLE archive_seal (
    source_run TEXT NOT NULL, first_seq INTEGER NOT NULL, last_seq INTEGER NOT NULL, sealed_at INTEGER NOT NULL,
    PRIMARY KEY (source_run, first_seq)
  ) WITHOUT ROWID;
  CREATE INDEX archive_seal_age ON archive_seal(sealed_at);
  CREATE TABLE archive_request (request_id TEXT PRIMARY KEY, sealed_at INTEGER NOT NULL) WITHOUT ROWID;
  CREATE INDEX archive_request_age ON archive_request(sealed_at);
`
