/** Read-only app database projections for team queries, scoped by @spaceId and @organizationOwner. */
const teamScope = `space_id = @spaceId AND owner_id = @organizationOwner AND kind = 'team'`

export const organizedTeamEpochIds = `
  SELECT conversation_id FROM conversation_category_members WHERE ${teamScope} AND source_id = @teamId
  UNION ALL
  SELECT conversation_id FROM conversation_user_state WHERE ${teamScope} AND source_id = @teamId`

// State takes precedence over filing without removing the assignment on unpin or restore.
export const organizedTeamRows = `
  SELECT source_id, conversation_id, NULL AS category_id, pinned_at IS NOT NULL AS pinned, hidden_at IS NOT NULL AS hidden
  FROM conversation_user_state WHERE ${teamScope}
  UNION ALL
  SELECT source_id, conversation_id, category_id, 0, 0
  FROM conversation_category_members m WHERE ${teamScope} AND NOT EXISTS (
    SELECT 1 FROM conversation_user_state s WHERE ${teamScope}
      AND s.source_id = m.source_id AND s.conversation_id = m.conversation_id
  )`
