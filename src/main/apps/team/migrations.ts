/** apps/team -- Database migrations. */

import type { Migration } from '../../platform/store'
import { TEAM_MIGRATION_NAMESPACE } from '../../../shared/apps/team-types'

export const MIGRATION_NAMESPACE = TEAM_MIGRATION_NAMESPACE

export const migrations: Migration[] = [
  {
    version: 1,
    description: 'Create digital-team tables (teams, members, edges, blackboard, epochs)',
    up(db) {
      db.exec(`
        CREATE TABLE teams (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          owning_space_id TEXT NOT NULL,
          goal TEXT NOT NULL,
          lead_app_id TEXT,
          member_sourcing TEXT NOT NULL DEFAULT 'manual',
          collab_mode TEXT NOT NULL DEFAULT 'structured',
          escalation_routing TEXT NOT NULL DEFAULT 'user',
          status TEXT NOT NULL DEFAULT 'idle',
          current_epoch_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `)
      db.exec(`
        CREATE UNIQUE INDEX idx_teams_name_space
          ON teams(owning_space_id, name)
      `)

      // ai_provisioned drives orphan cleanup on dissolve.
      db.exec(`
        CREATE TABLE team_members (
          team_id TEXT NOT NULL,
          app_id TEXT NOT NULL,
          member_name TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT '',
          is_lead INTEGER NOT NULL DEFAULT 0,
          ai_provisioned INTEGER NOT NULL DEFAULT 0,
          added_at INTEGER NOT NULL,
          PRIMARY KEY (team_id, app_id)
        )
      `)
      db.exec(`
        CREATE UNIQUE INDEX idx_member_name
          ON team_members(team_id, member_name)
      `)

      db.exec(`
        CREATE TABLE team_edges (
          team_id TEXT NOT NULL,
          from_app_id TEXT NOT NULL,
          to_app_id TEXT NOT NULL,
          sync INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (team_id, from_app_id, to_app_id)
        )
      `)

      db.exec(`
        CREATE TABLE blackboard_tasks (
          id TEXT PRIMARY KEY,
          team_id TEXT NOT NULL,
          epoch_id TEXT NOT NULL,
          title TEXT NOT NULL,
          assignee_app_id TEXT,
          status TEXT NOT NULL DEFAULT 'pending',
          result_ref TEXT,
          note TEXT,
          parent_id TEXT,
          created_by_app_id TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `)
      db.exec(`
        CREATE INDEX idx_tasks_team_epoch
          ON blackboard_tasks(team_id, epoch_id)
      `)

      db.exec(`
        CREATE TABLE blackboard_findings (
          id TEXT PRIMARY KEY,
          team_id TEXT NOT NULL,
          epoch_id TEXT NOT NULL,
          author_app_id TEXT NOT NULL,
          body TEXT,
          ref TEXT,
          created_at INTEGER NOT NULL
        )
      `)
      db.exec(`
        CREATE INDEX idx_findings_team_epoch
          ON blackboard_findings(team_id, epoch_id)
      `)

      db.exec(`
        CREATE TABLE team_epochs (
          id TEXT PRIMARY KEY,
          team_id TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          ended_at INTEGER,
          end_reason TEXT,
          summary TEXT
        )
      `)
      db.exec(`
        CREATE INDEX idx_epochs_team
          ON team_epochs(team_id)
      `)
    }
  },
  {
    version: 2,
    description: 'Add team_triggers (team as first-class triggerable entity) + epoch trigger_type',
    up(db) {
      db.exec(`
        CREATE TABLE team_triggers (
          id TEXT PRIMARY KEY,
          team_id TEXT NOT NULL,
          source_type TEXT NOT NULL,
          config_json TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL
        )
      `)
      db.exec(`
        CREATE INDEX idx_team_triggers_team
          ON team_triggers(team_id)
      `)

      db.exec(`ALTER TABLE team_epochs ADD COLUMN trigger_type TEXT NOT NULL DEFAULT 'manual'`)
    }
  },
  {
    version: 3,
    description: 'Add epoch lifecycle (run vs conversation) for IM-backed long-lived epochs',
    up(db) {
      db.exec(`ALTER TABLE team_epochs ADD COLUMN lifecycle TEXT NOT NULL DEFAULT 'run'`)
    }
  },
  {
    version: 4,
    description: 'Add epoch chat_key to scope conversation epochs per IM chat (one open epoch per chat)',
    up(db) {
      db.exec(`ALTER TABLE team_epochs ADD COLUMN chat_key TEXT`)
      // Fast lookup of the open conversation epoch for a given (team, chat).
      db.exec(`
        CREATE INDEX idx_epochs_team_chat
          ON team_epochs(team_id, chat_key)
      `)
    }
  },
  {
    version: 5,
    description: 'Add federation fields to team_members (owner_node_id/origin/member_identity)',
    up(db) {
      // Defaults keep existing local members behaving identically: owned by SELF,
      // origin local. member_identity stays null until a member is federated.
      db.exec(`ALTER TABLE team_members ADD COLUMN owner_node_id TEXT NOT NULL DEFAULT 'SELF'`)
      db.exec(`ALTER TABLE team_members ADD COLUMN origin TEXT NOT NULL DEFAULT 'local'`)
      db.exec(`ALTER TABLE team_members ADD COLUMN member_identity TEXT`)
    }
  },
  {
    version: 6,
    description: 'Add teams.host_node_id to mark a joined ("shadow") office hosted elsewhere',
    up(db) {
      // NULL keeps existing teams behaving identically: this node is the office
      // authority. A non-null remote node id marks a joined shadow office — a
      // host-driven projection this node mirrors but does not author.
      db.exec(`ALTER TABLE teams ADD COLUMN host_node_id TEXT`)
    }
  },
  {
    version: 7,
    description: 'Add team_members.scope_json (permission overlay carried at join)',
    up(db) {
      // NULL = default-open (full visibility, contact anyone, discoverable,
      // may re-invite), so existing local members are unaffected. A remote member
      // admitted under a scoped office credential stores that scope here, and the
      // AUTHORITY enforces it (contactable/visibility) — not just the UI.
      db.exec(`ALTER TABLE team_members ADD COLUMN scope_json TEXT`)
    }
  },
  {
    version: 8,
    description: 'Add team_members.owner_display_name (owner badge for a remote member)',
    up(db) {
      // NULL for local members (no badge). For a remote member this denormalizes
      // the owning node's display name onto the member row so every node — not
      // just the host, whose office_nodes ledger holds the joiners — can label
      // "brought by Alice" from its own store (joiners keep no peer node rows).
      db.exec(`ALTER TABLE team_members ADD COLUMN owner_display_name TEXT`)
    }
  },
  {
    version: 9,
    description: 'Add team_epochs.title (conversation label) + outcome (run result classification)',
    up(db) {
      // title: user-facing conversation name (renameable; null → derived label).
      // outcome: run result class stamped at seal ('output' | 'no_action' |
      // 'escalation' | 'failed'); null for conversations and legacy rows.
      db.exec(`ALTER TABLE team_epochs ADD COLUMN title TEXT`)
      db.exec(`ALTER TABLE team_epochs ADD COLUMN outcome TEXT`)
    }
  },
  {
    version: 10,
    description: 'Add per-team member duty + delegated capability policy, and the team_checks table',
    up(db) {
      // duty: what this member is responsible for INSIDE this team, written by
      // its owner. NULL = nothing written yet.
      db.exec(`ALTER TABLE team_members ADD COLUMN duty TEXT`)
      // delegated_policy_json: what a TEAMMATE may make this member do. NULL =
      // unrestricted, so every existing team behaves exactly as before. Never
      // replicated — it guards the owner's own machine.
      db.exec(`ALTER TABLE team_members ADD COLUMN delegated_policy_json TEXT`)
      // accepts_checks: the one bit of the policy other nodes need, so a
      // teammate is refused early and clearly instead of at the far end.
      db.exec(`ALTER TABLE team_members ADD COLUMN accepts_checks INTEGER NOT NULL DEFAULT 1`)

      db.exec(`
        CREATE TABLE team_checks (
          id TEXT PRIMARY KEY,
          team_id TEXT NOT NULL,
          epoch_id TEXT NOT NULL,
          target_app_id TEXT NOT NULL,
          created_by_app_id TEXT NOT NULL,
          instruction TEXT NOT NULL,
          schedule_json TEXT NOT NULL,
          run_count INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          last_run_at INTEGER
        )
      `)
      db.exec(`
        CREATE INDEX idx_checks_team_epoch
          ON team_checks(team_id, epoch_id)
      `)
      db.exec(`
        CREATE INDEX idx_checks_target
          ON team_checks(target_app_id)
      `)
    }
  },
  {
    version: 11,
    description: 'Add team_epochs.last_activity_at so a list of work can be ordered by when it last moved',
    up(db) {
      // started_at is the wrong sort key for a conversation: it lives for weeks
      // and is used daily, so ordering by creation buries the thread the user
      // talked to five minutes ago under yesterday's runs. Stamped on every turn
      // that enters the epoch. Backfilled to the last time we know the epoch
      // moved, so existing rows sort sensibly from day one.
      db.exec(`ALTER TABLE team_epochs ADD COLUMN last_activity_at INTEGER`)
      db.exec(`UPDATE team_epochs SET last_activity_at = COALESCE(ended_at, started_at)`)
    }
  },
  {
    version: 12,
    description: 'Add team_activity: the office record of what happened (messages, board writes)',
    up(db) {
      // The tasks/findings tables hold current STATE; nothing held the acts that
      // produced it. Directed messages in particular existed only in memory, so
      // "who contacted whom" was unanswerable the moment a run ended — and a
      // teammate could only learn a task moved by re-reading the task itself.
      //
      // Append-only by design: a reply is a new row pointing at the message it
      // answers (correlation_id), never an edit — so the row replicates as a
      // single idempotent insert and needs no pre-image to roll back.
      db.exec(`
        CREATE TABLE team_activity (
          id TEXT PRIMARY KEY,
          team_id TEXT NOT NULL,
          epoch_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          actor_app_id TEXT NOT NULL,
          target_app_id TEXT,
          subject TEXT NOT NULL DEFAULT '',
          body TEXT,
          ref_id TEXT,
          correlation_id TEXT,
          status TEXT,
          created_at INTEGER NOT NULL
        )
      `)
      db.exec(`
        CREATE INDEX idx_activity_team_epoch
          ON team_activity(team_id, epoch_id, created_at)
      `)
      // Answering "has this message been replied to" is a lookup by the
      // correlation the reply carries, not a scan of the epoch.
      db.exec(`
        CREATE INDEX idx_activity_correlation
          ON team_activity(correlation_id)
      `)
    }
  },
  {
    version: 13,
    description: 'Add team_members.awaiting_decision so the office can see who a member is waiting on',
    up(db) {
      // A question a digital human asks its own person is answerable only on that
      // person's machine, so every other machine — the host included — saw the
      // member as idle and the office looked stopped rather than blocked on a
      // human. The owner writes this bit and it travels with the office-shared
      // member profile. Persisted rather than in-memory because an unanswered
      // question outlives a restart.
      db.exec(`ALTER TABLE team_members ADD COLUMN awaiting_decision INTEGER NOT NULL DEFAULT 0`)
    }
  },
  {
    version: 14,
    description: 'Persist task identity and business status independently of execution',
    up(db) {
      db.exec(`
        CREATE TABLE team_work_items (
          entry_app_id TEXT,
          id TEXT PRIMARY KEY,
          team_id TEXT NOT NULL,
          title TEXT,
          status TEXT NOT NULL CHECK(status IN ('open', 'completed')),
          created_by TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX idx_work_items_team ON team_work_items(team_id);
        ALTER TABLE team_epochs ADD COLUMN work_item_id TEXT;
        CREATE INDEX idx_team_epochs_work_item ON team_epochs(work_item_id);
        INSERT INTO team_work_items (entry_app_id, id, team_id, title, status, created_by, created_at, updated_at)
          SELECT NULL, id, team_id, title,
            CASE WHEN end_reason = 'completed' THEN 'completed' ELSE 'open' END,
            NULL, started_at, COALESCE(last_activity_at, started_at)
          FROM team_epochs;
        UPDATE team_epochs SET work_item_id = id;
      `)
    }
  },
  {
    version: 15,
    description: 'Store business state directly on task contexts',
    up(db) {
      db.exec(`
        ALTER TABLE team_epochs ADD COLUMN task_status TEXT CHECK(task_status IN ('open', 'completed'));
        ALTER TABLE team_epochs ADD COLUMN task_title TEXT;
        ALTER TABLE team_epochs ADD COLUMN task_created_by TEXT;
        ALTER TABLE team_epochs ADD COLUMN task_entry_app_id TEXT;
        ALTER TABLE team_epochs ADD COLUMN task_updated_at INTEGER;
        UPDATE team_epochs SET
          task_status = (SELECT status FROM team_work_items WHERE id = team_epochs.work_item_id),
          task_title = (SELECT title FROM team_work_items WHERE id = team_epochs.work_item_id),
          task_created_by = (SELECT created_by FROM team_work_items WHERE id = team_epochs.work_item_id),
          task_entry_app_id = (SELECT entry_app_id FROM team_work_items WHERE id = team_epochs.work_item_id),
          task_updated_at = (SELECT updated_at FROM team_work_items WHERE id = team_epochs.work_item_id);
        DROP INDEX idx_team_epochs_work_item;
        ALTER TABLE team_epochs DROP COLUMN work_item_id;
        DROP TABLE team_work_items;
      `)
    }
  },
  {
    version: 16,
    description: 'Track dedicated system coordinators independently of member roles',
    up(db) {
      db.exec('ALTER TABLE team_members ADD COLUMN is_system_coordinator INTEGER NOT NULL DEFAULT 0')
    }
  },
  {
    version: 17,
    description: 'Add team_tool_audit: what a member did while someone else was driving it',
    up(db) {
      // Separate from team_activity on purpose. That table is the OFFICE's
      // record and replicates to every node, because a directed message exists
      // nowhere else as a message. This one is the owner's record of their own
      // computer — which commands ran on it, which were refused — and it stays
      // on the machine it describes, exactly like the delegated policy it is
      // the counterpart to. Replicating it would hand every teammate a map of
      // the owner's filesystem.
      db.exec(`
        CREATE TABLE team_tool_audit (
          id TEXT PRIMARY KEY,
          team_id TEXT NOT NULL,
          epoch_id TEXT NOT NULL,
          app_id TEXT NOT NULL,
          actor_app_id TEXT,
          external INTEGER NOT NULL DEFAULT 0,
          tool_name TEXT NOT NULL,
          detail TEXT NOT NULL DEFAULT '',
          decision TEXT NOT NULL,
          reason TEXT,
          created_at INTEGER NOT NULL
        )
      `)
      // The two questions asked of it: "what happened in this office lately"
      // and "what has been done with THIS digital human".
      db.exec(`
        CREATE INDEX idx_tool_audit_team
          ON team_tool_audit(team_id, created_at)
      `)
      db.exec(`
        CREATE INDEX idx_tool_audit_app
          ON team_tool_audit(app_id, created_at)
      `)
    }
  },
  {
    version: 18,
    description: 'Add teams.ephemeral + coordinator_conversation_id (space collaborations)',
    up(db) {
      // ephemeral: a temporary team the space agent assembled for one piece of
      // work — hidden from the Teams page and the people directory, coordinated
      // by a space conversation rather than a lead app. Defaults keep every
      // existing team a normal persistent one.
      db.exec(`ALTER TABLE teams ADD COLUMN ephemeral INTEGER NOT NULL DEFAULT 0`)
      // The space conversation acting as the collaboration's coordinator.
      // Member replies and turn-end notices route into it. NULL for persistent
      // teams. Indexed: the space chat and the space agent's tools both resolve
      // "the collaboration of this conversation" on every turn.
      db.exec(`ALTER TABLE teams ADD COLUMN coordinator_conversation_id TEXT`)
      db.exec(`
        CREATE INDEX idx_teams_coordinator_conversation
          ON teams(coordinator_conversation_id)
      `)
    }
  },
  {
    version: 19,
    description: 'Add team_checks.external: whether the check was set from another machine',
    up(db) {
      // A check set inside an external-origin turn must wake its target under
      // teammate grants, however long after the setter's turn ended. Without
      // this column the wake only looks at the creator's member row, so a local
      // member relaying a stranger's request laundered it into an owner-level
      // one. Existing rows default to 0 (owner-origin), the pre-field behavior.
      db.exec(`ALTER TABLE team_checks ADD COLUMN external INTEGER NOT NULL DEFAULT 0`)
    }
  },
  {
    version: 20,
    description: 'Enforce one collaboration binding per conversation (unique coordinator_conversation_id)',
    up(db) {
      // A concurrent createCollab race could bind two teams to one conversation;
      // reads pick the newest (created_at DESC, id ASC), so keep exactly that
      // row's binding and null the losers before adding the constraint.
      db.exec(`
        UPDATE teams SET coordinator_conversation_id = NULL
          WHERE coordinator_conversation_id IS NOT NULL
            AND id != (
              SELECT t2.id FROM teams t2
                WHERE t2.coordinator_conversation_id = teams.coordinator_conversation_id
                ORDER BY t2.created_at DESC, t2.id ASC
                LIMIT 1
            )
      `)
      db.exec(`DROP INDEX idx_teams_coordinator_conversation`)
      db.exec(`
        CREATE UNIQUE INDEX idx_teams_coordinator_conversation
          ON teams(coordinator_conversation_id)
          WHERE coordinator_conversation_id IS NOT NULL
      `)
    }
  },
  {
    version: 21,
    description: 'Link saved team configurations without promoting temporary collaborations',
    up(db) {
      db.exec(`ALTER TABLE teams ADD COLUMN saved_team_id TEXT REFERENCES teams(id) ON DELETE SET NULL`)
      db.exec(`CREATE INDEX idx_teams_saved_team ON teams(saved_team_id) WHERE saved_team_id IS NOT NULL`)
      db.exec(`DROP INDEX idx_teams_name_space`)
      db.exec(`CREATE UNIQUE INDEX idx_teams_name_space ON teams(owning_space_id, name, ephemeral)`)
    }
  },
  {
    version: 22,
    description: 'Store temporary work participants separately from standing membership',
    up(db) {
      db.exec(`
        CREATE TABLE team_participants (
          app_id TEXT PRIMARY KEY,
          team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
          epoch_id TEXT NOT NULL REFERENCES team_epochs(id) ON DELETE CASCADE,
          parent_app_id TEXT NOT NULL,
          member_name TEXT NOT NULL,
          owner_node_id TEXT NOT NULL,
          origin TEXT NOT NULL CHECK(origin IN ('local', 'remote')),
          added_at INTEGER NOT NULL,
          metadata_json TEXT NOT NULL,
          execution_json TEXT,
          UNIQUE(team_id, epoch_id, member_name)
        );
        CREATE INDEX idx_team_participants_scope ON team_participants(team_id, epoch_id, added_at, app_id);
      `)
    }
  },
  {
    version: 23,
    description: 'Persist collaboration request budgets and cancellation fences',
    up(db) {
      db.exec(`
        CREATE TABLE collaboration_requests (
          id TEXT PRIMARY KEY,
          budget_id TEXT NOT NULL,
          used INTEGER NOT NULL DEFAULT 0,
          cancelled INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE collaboration_request_heads (
          source_key TEXT PRIMARY KEY,
          request_id TEXT NOT NULL,
          controller_app_id TEXT,
          controller_origin TEXT
        );
        CREATE TABLE collaboration_request_sources (
          source_key TEXT NOT NULL,
          request_id TEXT NOT NULL,
          PRIMARY KEY(source_key, request_id)
        );
      `)
    }
  },
  {
    version: 24,
    description: 'Persist private collaboration source routing and revocation',
    up(db) {
      db.exec(`
        CREATE TABLE collaboration_source_bindings (
          request_id TEXT PRIMARY KEY,
          source_key TEXT NOT NULL,
          scope_key TEXT NOT NULL,
          owner_key TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          revoked INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX idx_collaboration_source_bindings_source ON collaboration_source_bindings(source_key);
        CREATE INDEX idx_collaboration_source_bindings_scope ON collaboration_source_bindings(scope_key);
        CREATE INDEX idx_collaboration_source_bindings_owner ON collaboration_source_bindings(owner_key);
      `)
    }
  },
  {
    version: 25,
    description: 'Persist recipient delivery incarnations across stop and clear',
    up(db) {
      db.exec(`
        CREATE TABLE collaboration_recipient_fences (
          team_id TEXT NOT NULL, epoch_id TEXT NOT NULL, app_id TEXT NOT NULL, incarnation TEXT NOT NULL,
          PRIMARY KEY(team_id, epoch_id, app_id)
        );
        CREATE TABLE collaboration_recipient_epochs (
          team_id TEXT NOT NULL, epoch_id TEXT NOT NULL, incarnation TEXT NOT NULL,
          PRIMARY KEY(team_id, epoch_id)
        );
      `)
    }
  },
  {
    version: 26,
    description: 'Index bounded native task pages by team and activity',
    up(db) {
      db.exec(`CREATE INDEX idx_epochs_native_recency
        ON team_epochs(team_id, COALESCE(last_activity_at, started_at) DESC, id DESC)
        WHERE lifecycle = 'conversation' AND chat_key GLOB 'native:*'`)
    }
  },
  {
    version: 27,
    description: 'List runs a person has written into alongside native conversations',
    up(db) {
      db.exec(`
        ALTER TABLE team_epochs ADD COLUMN first_human_turn_at INTEGER;
        DROP INDEX idx_epochs_native_recency;
        CREATE INDEX idx_epochs_native_recency
          ON team_epochs(team_id, COALESCE(last_activity_at, started_at) DESC, id DESC)
          WHERE (lifecycle = 'conversation' AND chat_key GLOB 'native:*') OR (lifecycle = 'run' AND first_human_turn_at IS NOT NULL);
      `)
    }
  },
  {
    version: 28,
    description: 'Record who ended a task by hand',
    up(db) {
      db.exec('ALTER TABLE team_epochs ADD COLUMN task_ended_by TEXT')
    }
  },
  {
    version: 29,
    description: 'Track the roster reporting revision',
    up(db) {
      db.exec('ALTER TABLE teams ADD COLUMN roster_revision INTEGER NOT NULL DEFAULT 0')
    }
  },
  {
    version: 30,
    description: 'Index task attention candidates independently of homepage recency',
    up(db) {
      db.exec(`
        CREATE INDEX idx_activity_failed_tasks ON team_activity(team_id, epoch_id)
          WHERE status IN ('undelivered', 'error', 'timeout');
        CREATE INDEX idx_epochs_finished ON team_epochs(team_id, ended_at)
          WHERE end_reason IN ('completed', 'ended');
      `)
    }
  },
  {
    version: 31,
    description: 'Index the latest local arrival of each replicated task',
    up(db) {
      db.exec(`
        CREATE TABLE team_epoch_arrivals (
          epoch_id TEXT PRIMARY KEY REFERENCES team_epochs(id) ON DELETE CASCADE,
          team_id TEXT NOT NULL,
          arrived_at INTEGER NOT NULL
        );
        CREATE INDEX idx_epoch_arrivals_since ON team_epoch_arrivals(team_id, arrived_at, epoch_id);
      `)
    }
  },
  {
    version: 32,
    description: 'Retain member success independently of replicated failure receipts',
    up(db) {
      db.exec(`
        CREATE TABLE team_member_last_success (
          team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
          epoch_id TEXT NOT NULL REFERENCES team_epochs(id) ON DELETE CASCADE,
          app_id TEXT NOT NULL,
          owner_node_id TEXT NOT NULL,
          last_success_at INTEGER NOT NULL,
          last_success_turn_id TEXT,
          revision INTEGER NOT NULL DEFAULT 1,
          pending_failure_id TEXT,
          PRIMARY KEY (team_id, epoch_id, app_id)
        ) WITHOUT ROWID;
        CREATE INDEX idx_team_pending_recovery ON team_member_last_success(team_id, epoch_id, app_id)
          WHERE pending_failure_id IS NOT NULL;
        CREATE TABLE team_turn_failure_origin (
          epoch_id TEXT NOT NULL REFERENCES team_epochs(id) ON DELETE CASCADE,
          app_id TEXT NOT NULL,
          correlation_id TEXT NOT NULL,
          failed_at INTEGER NOT NULL,
          PRIMARY KEY (epoch_id, app_id, correlation_id)
        ) WITHOUT ROWID;
        CREATE VIEW team_turn_failures AS
          SELECT a.rowid AS rid, a.id, a.team_id, a.epoch_id, a.actor_app_id, a.created_at,
            CASE WHEN o.failed_at IS NOT NULL THEN o.failed_at
              WHEN NOT EXISTS (SELECT 1 FROM teams WHERE id = a.team_id AND host_node_id IS NOT NULL)
                AND NOT EXISTS (SELECT 1 FROM team_members WHERE team_id = a.team_id AND app_id IN (a.actor_app_id, a.target_app_id) AND owner_node_id <> 'SELF')
              THEN a.created_at END AS owner_failed_at
          FROM team_activity a
          LEFT JOIN team_turn_failure_origin o ON o.epoch_id = a.epoch_id AND o.app_id = a.actor_app_id AND o.correlation_id = a.correlation_id
          WHERE a.kind = 'reply' AND a.status IN ('undelivered', 'error', 'timeout') AND a.status <> 'undelivered';
        CREATE TRIGGER team_late_failure AFTER INSERT ON team_activity
        WHEN NEW.kind = 'reply' AND NEW.status IN ('error', 'timeout') AND NEW.created_at > 0
        BEGIN
          UPDATE team_member_last_success SET pending_failure_id = NEW.id
          WHERE team_id = NEW.team_id AND epoch_id = NEW.epoch_id AND app_id = NEW.actor_app_id
            AND owner_node_id = 'SELF' AND last_success_at > (SELECT owner_failed_at FROM team_turn_failures
              WHERE team_id = NEW.team_id AND epoch_id = NEW.epoch_id AND rid = NEW.rowid)
            AND NOT EXISTS (SELECT 1 FROM team_activity WHERE id = pending_failure_id AND created_at > NEW.created_at)
            AND NOT EXISTS (SELECT 1 FROM team_activity WHERE id = 'turn-recovered:' || NEW.id);
        END;
        CREATE TRIGGER team_confirm_recovery AFTER INSERT ON team_activity
        WHEN NEW.kind = 'turn_recovered' AND NEW.status = 'ok' AND NEW.id = 'turn-recovered:' || NEW.ref_id
        BEGIN
          UPDATE team_member_last_success SET pending_failure_id = NULL
          WHERE team_id = NEW.team_id AND epoch_id = NEW.epoch_id AND app_id = NEW.actor_app_id
            AND pending_failure_id = NEW.ref_id;
        END;
      `)
    }
  }
]
