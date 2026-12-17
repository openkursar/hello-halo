import type { Migration } from '../../../platform/store'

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
}]

export const PROJECTION_VERSION = 8

export const createProjections = `
  CREATE TABLE p_activity (
    activity_id TEXT PRIMARY KEY, execution_id TEXT, execution_seq INTEGER NOT NULL, accepted_at INTEGER NOT NULL, first_started_at INTEGER,
    ended_at INTEGER, last_fact_at INTEGER NOT NULL, work_kind TEXT NOT NULL, feature TEXT, trigger TEXT NOT NULL,
    initiator TEXT, channel TEXT, run_id TEXT, conversation_id TEXT,
    app_dim INTEGER NOT NULL, team_dim INTEGER NOT NULL, workspace_dim INTEGER NOT NULL,
    status TEXT NOT NULL, ended_by TEXT, work_ms INTEGER NOT NULL DEFAULT 0,
    tokens INTEGER NOT NULL DEFAULT 0, estimated INTEGER NOT NULL DEFAULT 0,
    complete INTEGER NOT NULL DEFAULT 0, partial INTEGER NOT NULL DEFAULT 0, missing INTEGER NOT NULL DEFAULT 0,
    tool_calls INTEGER NOT NULL DEFAULT 0, decision_count INTEGER NOT NULL DEFAULT 0,
    open_decisions INTEGER NOT NULL DEFAULT 0, link_seq INTEGER
  );
  CREATE INDEX p_activity_latest ON p_activity(last_fact_at DESC, activity_id);
  CREATE INDEX p_activity_run ON p_activity(run_id) WHERE run_id IS NOT NULL;
  CREATE INDEX p_activity_app ON p_activity(app_dim, first_started_at DESC, activity_id);
  CREATE INDEX p_activity_open ON p_activity(activity_id) WHERE ended_at IS NULL;
  CREATE INDEX p_automation_failed ON p_activity(first_started_at DESC, app_dim) WHERE work_kind = 'automation' AND status = 'failed';
  CREATE INDEX p_automation_break ON p_activity(app_dim, COALESCE(first_started_at, accepted_at) DESC) WHERE work_kind = 'automation' AND status <> 'failed';
  CREATE TABLE p_segment (
    segment_id TEXT PRIMARY KEY, activity_id TEXT NOT NULL, execution_id TEXT NOT NULL,
    start_seq INTEGER NOT NULL, started_at INTEGER NOT NULL, last_fact_at INTEGER NOT NULL, ended_at INTEGER,
    tz_offset_min INTEGER NOT NULL, time_zone TEXT
  );
  CREATE INDEX p_segment_open ON p_segment(segment_id) WHERE ended_at IS NULL;
  CREATE TABLE p_activity_time (
    activity_id TEXT NOT NULL, blocking INTEGER NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER NOT NULL,
    tz_offset_min INTEGER NOT NULL, time_zone TEXT,
    PRIMARY KEY (activity_id, blocking, started_at)
  ) WITHOUT ROWID;
  CREATE TABLE p_message (
    conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, segment_id TEXT NOT NULL,
    PRIMARY KEY (conversation_id, message_id, segment_id)
  ) WITHOUT ROWID;
  CREATE TABLE p_activity_day (
    day TEXT NOT NULL, activity_id TEXT NOT NULL, occurred_at INTEGER NOT NULL,
    started INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, work_ms INTEGER NOT NULL DEFAULT 0,
    added INTEGER NOT NULL DEFAULT 0, removed INTEGER NOT NULL DEFAULT 0, decisions INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, activity_id)
  ) WITHOUT ROWID;
  CREATE INDEX p_activity_day_activity ON p_activity_day(activity_id, day);
  CREATE TABLE p_model (
    seq INTEGER PRIMARY KEY, activity_id TEXT, segment_id TEXT, request_id TEXT NOT NULL,
    attempt INTEGER NOT NULL, dispatch INTEGER NOT NULL, work_kind TEXT NOT NULL,
    app_dim INTEGER NOT NULL, team_dim INTEGER NOT NULL, workspace_dim INTEGER NOT NULL, model_dim INTEGER NOT NULL,
    day TEXT NOT NULL, ended_at INTEGER NOT NULL, counted INTEGER NOT NULL DEFAULT 1, outcome TEXT NOT NULL,
    tokens INTEGER NOT NULL, estimated INTEGER NOT NULL, coverage TEXT NOT NULL,
    attempt_tokens INTEGER, attempt_started_at INTEGER,
    UNIQUE (request_id, attempt, dispatch)
  );
  CREATE INDEX p_model_activity ON p_model(activity_id, model_dim) WHERE counted = 1;
  CREATE INDEX p_model_segment ON p_model(segment_id);
  CREATE INDEX p_model_counted ON p_model(model_dim, ended_at DESC, seq DESC, activity_id) WHERE counted = 1;
  CREATE TABLE p_daily_tokens (
    day TEXT NOT NULL, work_kind TEXT NOT NULL, app_dim INTEGER NOT NULL, team_dim INTEGER NOT NULL,
    workspace_dim INTEGER NOT NULL, model_dim INTEGER NOT NULL, total INTEGER NOT NULL, estimated INTEGER NOT NULL,
    complete INTEGER NOT NULL, partial INTEGER NOT NULL, missing INTEGER NOT NULL,
    attempts INTEGER NOT NULL, retries INTEGER NOT NULL, failed INTEGER NOT NULL,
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
    PRIMARY KEY(day, file_key, activity_id, work_kind, app_dim, team_dim, workspace_dim)
  ) WITHOUT ROWID;
  CREATE INDEX p_daily_file_activity ON p_daily_file(activity_id, file_key);
  CREATE TABLE p_daily_activity (
    day TEXT NOT NULL, work_kind TEXT NOT NULL, app_dim INTEGER NOT NULL, team_dim INTEGER NOT NULL,
    workspace_dim INTEGER NOT NULL, started INTEGER NOT NULL, failed INTEGER NOT NULL, work_ms INTEGER NOT NULL,
    added INTEGER NOT NULL, removed INTEGER NOT NULL, decisions INTEGER NOT NULL,
    PRIMARY KEY(day, work_kind, app_dim, team_dim, workspace_dim)
  ) WITHOUT ROWID;
`

export const dropProjections = `
  DROP TABLE IF EXISTS p_activity;
  DROP TABLE IF EXISTS p_segment;
  DROP TABLE IF EXISTS p_activity_time;
  DROP TABLE IF EXISTS p_message;
  DROP TABLE IF EXISTS p_activity_day;
  DROP TABLE IF EXISTS p_model;
  DROP TABLE IF EXISTS p_daily_tokens;
  DROP TABLE IF EXISTS p_daily_activity;
  DROP TABLE IF EXISTS p_daily_file;
  DROP TABLE IF EXISTS p_daily_call;
  DROP TABLE IF EXISTS p_gap;
`
