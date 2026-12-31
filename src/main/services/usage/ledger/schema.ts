import type { Migration } from '../../../platform/store/node'
import { createRetentionSchema } from './retention-schema'
import { compositionColumns } from './token-totals'
import { createTelemetryTables } from '../telemetry-schema'

export const usageMigrations: Migration[] = [{
  version: 1,
  description: 'Create the immutable usage ledger',
  up(db) {
    db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE dim (
        id INTEGER PRIMARY KEY, kind TEXT NOT NULL, key TEXT NOT NULL, display_name TEXT, deleted INTEGER NOT NULL DEFAULT 0,
        first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, UNIQUE (kind, key)
      );
      CREATE TABLE fact (
        seq INTEGER PRIMARY KEY, event_id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, v INTEGER NOT NULL,
        occurred_at INTEGER NOT NULL, observed_at INTEGER NOT NULL, tz_offset_min INTEGER NOT NULL, day TEXT NOT NULL,
        activity_id TEXT, segment_id TEXT, request_id TEXT, attempt INTEGER, dispatch INTEGER, tool_call_id TEXT,
        work_kind TEXT NOT NULL, feature TEXT, owner_node_id TEXT, conversation_id TEXT,
        app_dim INTEGER NOT NULL, team_dim INTEGER NOT NULL, workspace_dim INTEGER NOT NULL,
        context TEXT, payload TEXT NOT NULL
      );
      CREATE INDEX fact_activity ON fact (activity_id, seq) WHERE activity_id IS NOT NULL;
      CREATE INDEX fact_segment ON fact (segment_id, seq) WHERE segment_id IS NOT NULL;
      CREATE INDEX fact_request ON fact (request_id, attempt, dispatch) WHERE request_id IS NOT NULL;
      CREATE INDEX fact_kind_time ON fact (kind, occurred_at, seq);
    `)
  },
}, {
  version: 2,
  description: 'Remove unused and redundant ledger indexes',
  up(db) {
    db.exec(`
      DROP INDEX fact_segment;
      DROP INDEX fact_request;
      DROP INDEX fact_activity;
      DROP INDEX fact_kind_time;
      CREATE INDEX fact_activity ON fact (activity_id) WHERE activity_id IS NOT NULL;
      CREATE INDEX fact_kind_time ON fact (kind, occurred_at);
    `)
  },
}, {
  version: 3,
  description: 'Preserve the observation timezone of segment starts',
  up(db) {
    db.exec('ALTER TABLE fact ADD COLUMN time_zone TEXT')
  },
}, {
  version: 4,
  description: 'Preserve archived usage, source identity and delivery progress',
  up(db) {
    db.exec('ALTER TABLE dim ADD COLUMN exportable INTEGER NOT NULL DEFAULT 0')
    db.exec(createRetentionSchema)
    db.exec(createTelemetryTables)
  },
}, {
  version: 5,
  description: 'Require verified provenance before exporting a digital human name',
  up(db) {
    // Earlier writers could re-enable a local label on an unverified observation.
    db.exec("UPDATE dim SET exportable = 0 WHERE kind = 'app' AND exportable <> 0")
  },
}, {
  version: 6,
  description: 'Retain token composition alongside archived totals',
  up(db) {
    // An older archive group contributes one opaque observation, never a measured zero.
    for (const name of compositionColumns) {
      const initial = name === 'observations' || name === 'unavailable' ? 1 : 0
      db.exec(`ALTER TABLE archive_tokens ADD COLUMN ${name} INTEGER NOT NULL DEFAULT ${initial}`)
    }
  },
}, {
  version: 7,
  description: 'Locate independent usage receipts in chronological order for capacity cleanup',
  up(db) {
    db.exec(`DROP INDEX fact_kind_time;
      CREATE INDEX fact_kind_time ON fact(kind, occurred_at) WHERE kind IN ('model_attempt','model_dispatch','tool_call','skill_load');
      CREATE INDEX fact_trigger_time ON fact(occurred_at) WHERE kind = 'trigger' AND activity_id IS NULL;
      CREATE INDEX fact_independent_time ON fact(occurred_at) WHERE activity_id IS NULL;
      CREATE TABLE usage_review_loss (activity_id TEXT PRIMARY KEY, through_seq INTEGER, missing INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE usage_history_loss (activity_id TEXT PRIMARY KEY, own INTEGER NOT NULL, delegates INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE expired_activity (activity_id TEXT PRIMARY KEY, expired_at INTEGER NOT NULL) WITHOUT ROWID;
      CREATE INDEX expired_activity_age ON expired_activity(expired_at);`)
  },
}]

export const PROJECTION_VERSION = 12

export const createProjections = `
  CREATE TABLE p_input_profile (seq INTEGER PRIMARY KEY, basis TEXT NOT NULL, estimator INTEGER NOT NULL, unclassified INTEGER NOT NULL, complete INTEGER NOT NULL);
  CREATE TABLE p_input_source (
    seq INTEGER NOT NULL, category TEXT NOT NULL, ref TEXT NOT NULL, carried INTEGER NOT NULL,
    repeated INTEGER NOT NULL, first INTEGER NOT NULL, unknown INTEGER NOT NULL,
    PRIMARY KEY(seq, category, ref)
  ) WITHOUT ROWID;
  CREATE INDEX p_input_reverse ON p_input_source(ref, category, seq);
  -- A retained request can still reference a tool whose producing activity was evicted.
  CREATE TABLE IF NOT EXISTS p_input_name (ref TEXT PRIMARY KEY, name TEXT NOT NULL) WITHOUT ROWID;
  CREATE TABLE p_activity (
    activity_id TEXT PRIMARY KEY, execution_id TEXT, execution_seq INTEGER NOT NULL, accepted_at INTEGER NOT NULL, first_started_at INTEGER,
    ended_at INTEGER, last_fact_at INTEGER NOT NULL, work_kind TEXT NOT NULL, feature TEXT, trigger TEXT NOT NULL,
    initiator TEXT, channel TEXT, run_id TEXT, conversation_id TEXT,
    app_dim INTEGER NOT NULL, team_dim INTEGER NOT NULL, workspace_dim INTEGER NOT NULL,
    status TEXT NOT NULL, ended_by TEXT, work_ms INTEGER NOT NULL DEFAULT 0,
    tokens INTEGER NOT NULL DEFAULT 0, estimated INTEGER NOT NULL DEFAULT 0,
    complete INTEGER NOT NULL DEFAULT 0, partial INTEGER NOT NULL DEFAULT 0, missing INTEGER NOT NULL DEFAULT 0,
    tool_calls INTEGER NOT NULL DEFAULT 0, decision_count INTEGER NOT NULL DEFAULT 0,
    open_decisions INTEGER NOT NULL DEFAULT 0, link_seq INTEGER, epoch_id TEXT, parent_activity TEXT, root_activity TEXT, parent_execution TEXT,
    moved INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX p_activity_moved ON p_activity(activity_id) WHERE moved = 1;
  CREATE INDEX p_activity_parent ON p_activity(parent_activity) WHERE parent_activity IS NOT NULL;
  CREATE INDEX p_activity_chat ON p_activity(conversation_id, workspace_dim) WHERE work_kind = 'space_chat' AND conversation_id IS NOT NULL;
  CREATE INDEX p_activity_review ON p_activity(conversation_id, workspace_dim) WHERE work_kind = 'space_chat' AND feature = 'code_review';
  CREATE INDEX p_activity_team ON p_activity(team_dim, epoch_id) WHERE work_kind = 'team' AND epoch_id IS NOT NULL;
  CREATE INDEX p_activity_human ON p_activity(app_dim, conversation_id) WHERE work_kind = 'human_chat' AND conversation_id IS NOT NULL;
  CREATE INDEX p_activity_latest ON p_activity(last_fact_at DESC, activity_id);
  CREATE INDEX p_activity_app ON p_activity(app_dim, first_started_at DESC, activity_id) WHERE app_dim <> 0;
  CREATE INDEX p_activity_open ON p_activity(activity_id) WHERE ended_at IS NULL;
  CREATE INDEX p_automation_failed ON p_activity(first_started_at DESC, app_dim) WHERE work_kind = 'automation' AND status = 'failed';
  CREATE INDEX p_automation_break ON p_activity(app_dim, COALESCE(first_started_at, accepted_at) DESC) WHERE work_kind = 'automation' AND status <> 'failed';
  CREATE TABLE p_segment (
    segment_id TEXT NOT NULL UNIQUE, activity_id TEXT NOT NULL, execution_id TEXT NOT NULL,
    start_seq INTEGER PRIMARY KEY, started_at INTEGER NOT NULL, last_fact_at INTEGER NOT NULL, ended_at INTEGER,
    tz_offset_min INTEGER NOT NULL, time_zone TEXT, workspace_dim INTEGER NOT NULL
  );
  CREATE INDEX p_segment_open ON p_segment(segment_id) WHERE ended_at IS NULL;
  CREATE INDEX p_segment_activity ON p_segment(activity_id);
  CREATE TABLE p_activity_time (
    activity_id TEXT NOT NULL, blocking INTEGER NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER NOT NULL,
    tz_offset_min INTEGER NOT NULL, time_zone TEXT, workspace_dim INTEGER NOT NULL,
    PRIMARY KEY (activity_id, blocking, started_at)
  ) WITHOUT ROWID;
  CREATE TABLE p_message (
    conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, segment_id TEXT NOT NULL,
    PRIMARY KEY (conversation_id, message_id, segment_id)
  ) WITHOUT ROWID;
  CREATE INDEX p_message_segment ON p_message(segment_id);
  CREATE TABLE p_activity_day (
    day TEXT NOT NULL, activity_id TEXT NOT NULL, workspace_dim INTEGER NOT NULL, occurred_at INTEGER NOT NULL,
    started INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, work_ms INTEGER NOT NULL DEFAULT 0,
    added INTEGER NOT NULL DEFAULT 0, removed INTEGER NOT NULL DEFAULT 0, decisions INTEGER NOT NULL DEFAULT 0,
    unknown_lines INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, activity_id, workspace_dim)
  ) WITHOUT ROWID;
  CREATE INDEX p_activity_day_activity ON p_activity_day(activity_id, day);
  CREATE TABLE p_model (
    seq INTEGER PRIMARY KEY, activity_id TEXT, segment_id TEXT, request_id TEXT NOT NULL,
    attempt INTEGER NOT NULL, dispatch INTEGER NOT NULL, work_kind TEXT NOT NULL,
    app_dim INTEGER NOT NULL, team_dim INTEGER NOT NULL, workspace_dim INTEGER NOT NULL, model_dim INTEGER NOT NULL,
    day TEXT NOT NULL, ended_at INTEGER NOT NULL, counted INTEGER NOT NULL DEFAULT 1, outcome TEXT NOT NULL,
    tokens INTEGER NOT NULL, estimated INTEGER NOT NULL, coverage TEXT NOT NULL,
    attempt_tokens INTEGER, attempt_started_at INTEGER, assigned_seq INTEGER, superseded_seq INTEGER, started_at INTEGER,
    UNIQUE (request_id, attempt, dispatch)
  );
  CREATE INDEX p_model_groups ON p_model(activity_id, request_id, attempt);
  CREATE INDEX p_model_segment ON p_model(segment_id);
  CREATE INDEX p_model_counted ON p_model(model_dim, ended_at) WHERE counted = 1;
  CREATE TABLE p_activity_tokens (
    day TEXT NOT NULL, activity_id TEXT NOT NULL, workspace_dim INTEGER NOT NULL, model_dim INTEGER NOT NULL,
    total INTEGER NOT NULL, estimated INTEGER NOT NULL, complete INTEGER NOT NULL, partial INTEGER NOT NULL, missing INTEGER NOT NULL,
    observations INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_known INTEGER NOT NULL, cache_estimated INTEGER NOT NULL,
    PRIMARY KEY(activity_id, day, workspace_dim, model_dim)
  ) WITHOUT ROWID;
  CREATE TABLE p_daily_tokens (
    day TEXT NOT NULL, work_kind TEXT NOT NULL, app_dim INTEGER NOT NULL, team_dim INTEGER NOT NULL,
    workspace_dim INTEGER NOT NULL, model_dim INTEGER NOT NULL, total INTEGER NOT NULL, estimated INTEGER NOT NULL,
    complete INTEGER NOT NULL, partial INTEGER NOT NULL, missing INTEGER NOT NULL,
    attempts INTEGER NOT NULL, retries INTEGER NOT NULL, failed INTEGER NOT NULL,
    ${compositionColumns.map(name => `${name} INTEGER NOT NULL DEFAULT 0`).join(', ')},
    PRIMARY KEY(day, work_kind, app_dim, team_dim, workspace_dim, model_dim)
  ) WITHOUT ROWID;
  CREATE TABLE p_daily_call (
    day TEXT NOT NULL, work_kind TEXT NOT NULL, app_dim INTEGER NOT NULL, team_dim INTEGER NOT NULL, workspace_dim INTEGER NOT NULL,
    category TEXT NOT NULL, key TEXT NOT NULL, name TEXT, server TEXT NOT NULL, scope TEXT, bucket INTEGER NOT NULL,
    calls INTEGER NOT NULL, succeeded INTEGER NOT NULL, failed INTEGER NOT NULL, rejected INTEGER NOT NULL,
    cancelled INTEGER NOT NULL, unfinished INTEGER NOT NULL, commands INTEGER NOT NULL, agent_tools INTEGER NOT NULL,
    PRIMARY KEY(day, work_kind, app_dim, team_dim, workspace_dim, category, key, server, bucket)
  ) WITHOUT ROWID;
  CREATE TABLE p_gap (seq INTEGER PRIMARY KEY, first_day TEXT NOT NULL, last_day TEXT NOT NULL);
  CREATE INDEX p_gap_end ON p_gap(last_day, first_day);
  CREATE TABLE p_daily_file (
    day TEXT NOT NULL, file_key TEXT NOT NULL, activity_id TEXT NOT NULL, work_kind TEXT NOT NULL,
    app_dim INTEGER NOT NULL, team_dim INTEGER NOT NULL, workspace_dim INTEGER NOT NULL,
    changes INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(day, file_key, activity_id, work_kind, app_dim, team_dim, workspace_dim)
  ) WITHOUT ROWID;
  CREATE INDEX p_daily_file_activity ON p_daily_file(activity_id, file_key);
  CREATE TABLE p_daily_activity (
    day TEXT NOT NULL, work_kind TEXT NOT NULL, app_dim INTEGER NOT NULL, team_dim INTEGER NOT NULL,
    workspace_dim INTEGER NOT NULL, started INTEGER NOT NULL, failed INTEGER NOT NULL, work_ms INTEGER NOT NULL,
    added INTEGER NOT NULL, removed INTEGER NOT NULL, decisions INTEGER NOT NULL, unknown_lines INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(day, work_kind, app_dim, team_dim, workspace_dim)
  ) WITHOUT ROWID;
`

export const dropProjections = `
  DROP TABLE IF EXISTS p_input_profile;
  DROP TABLE IF EXISTS p_input_source;
  DROP TABLE IF EXISTS p_activity;
  DROP TABLE IF EXISTS p_segment;
  DROP TABLE IF EXISTS p_activity_time;
  DROP TABLE IF EXISTS p_message;
  DROP TABLE IF EXISTS p_activity_day;
  DROP TABLE IF EXISTS p_model;
  DROP TABLE IF EXISTS p_activity_tokens;
  DROP TABLE IF EXISTS p_daily_tokens;
  DROP TABLE IF EXISTS p_daily_activity;
  DROP TABLE IF EXISTS p_daily_file;
  DROP TABLE IF EXISTS p_daily_call;
  DROP TABLE IF EXISTS p_gap;
`
