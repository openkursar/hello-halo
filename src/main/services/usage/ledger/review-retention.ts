import type Database from 'better-sqlite3'

export const REVIEW_LOSS = { continuation: 1, delegates: 2 } as const

// The first user follow-up ends a review. Its sequence must outlive the message itself.
export function createReviewRetention(db: Database.Database) {
  const preserve = db.prepare(`WITH candidate AS (
    SELECT r.activity_id, r.execution_seq AS start, r.conversation_id, r.workspace_dim, a.execution_seq AS seq,
      a.trigger = 'user_message' AND a.initiator IS NOT 'ai' AS boundary, a.activity_id AS removed
    FROM p_activity a CROSS JOIN p_activity r
    WHERE a.activity_id = ? AND a.work_kind = 'space_chat'
      AND r.work_kind = 'space_chat' AND r.feature = 'code_review'
      AND r.conversation_id = a.conversation_id AND r.workspace_dim = a.workspace_dim AND r.execution_seq < a.execution_seq
    ORDER BY r.execution_seq LIMIT 1
  ) INSERT INTO usage_review_loss(activity_id, through_seq, missing)
    SELECT c.activity_id, CASE WHEN c.boundary THEN c.seq END,
      CASE WHEN c.boundary THEN 0 WHEN h.delegates THEN ${REVIEW_LOSS.continuation | REVIEW_LOSS.delegates} ELSE ${REVIEW_LOSS.continuation} END
    FROM candidate c LEFT JOIN usage_review_loss l ON l.activity_id = c.activity_id
    LEFT JOIN usage_history_loss h ON h.activity_id = c.removed
    WHERE (l.through_seq IS NULL OR c.seq < l.through_seq) AND NOT EXISTS (
      SELECT 1 FROM p_activity p WHERE p.work_kind = 'space_chat' AND p.conversation_id = c.conversation_id
        AND p.workspace_dim = c.workspace_dim AND p.execution_seq > c.start AND p.execution_seq < c.seq
        AND p.trigger = 'user_message' AND p.initiator IS NOT 'ai'
    ) ON CONFLICT(activity_id) DO UPDATE SET
      through_seq = COALESCE(excluded.through_seq, through_seq), missing = missing | excluded.missing`)
  return (activityId: string) => { preserve.run(activityId) }
}
