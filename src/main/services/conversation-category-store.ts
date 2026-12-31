import type { DatabaseManager, Migration } from '../platform/store'
import {
  categoryRowKey, type Category, type CategoryDelta, type CategoryEdit, type CategoryMove,
  type CategoryPatch, type CategoryRef, type ConversationCategories
} from '../../shared/types/conversation-categories'

function normalizedName(name: string) {
  return name.trim().normalize('NFKC').toLowerCase()
}

const migrations: Migration[] = [{
  version: 1,
  description: 'Store ordered conversation categories and per-owner assignments',
  up(db) {
    db.exec(`
      CREATE TABLE conversation_categories (
        space_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        id TEXT NOT NULL,
        name TEXT NOT NULL,
        position INTEGER NOT NULL,
        PRIMARY KEY (space_id, owner_id, id)
      );
      CREATE TABLE conversation_category_members (
        space_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        category_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        source_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        PRIMARY KEY (space_id, owner_id, kind, source_id, conversation_id),
        FOREIGN KEY (space_id, owner_id, category_id)
          REFERENCES conversation_categories (space_id, owner_id, id) ON DELETE CASCADE,
        CHECK ((kind = 'chat' AND source_id = '') OR (kind IN ('app', 'team') AND source_id <> ''))
      ) WITHOUT ROWID;
      CREATE INDEX category_members_by_group ON conversation_category_members (space_id, owner_id, category_id);
      CREATE INDEX category_members_by_team ON conversation_category_members (source_id) WHERE kind = 'team';
      CREATE UNIQUE INDEX category_members_by_chat ON conversation_category_members (space_id, conversation_id, owner_id) WHERE kind <> 'team';
    `)
  }
}, {
  version: 2,
  description: 'Enforce normalized category names and index ordered edits',
  up(db) {
    db.exec(`ALTER TABLE conversation_categories ADD COLUMN normalized_name TEXT NOT NULL DEFAULT ''`)
    const setName = db.prepare('UPDATE conversation_categories SET normalized_name = ? WHERE rowid = ?')
    for (const row of db.prepare<[], { rowid: number; name: string }>('SELECT rowid, name FROM conversation_categories').all()) {
      setName.run(normalizedName(row.name), row.rowid)
    }
    db.exec(`
      CREATE UNIQUE INDEX categories_by_name ON conversation_categories (space_id, owner_id, normalized_name);
      CREATE INDEX categories_by_position ON conversation_categories (space_id, owner_id, position);
    `)
  }
}, {
  version: 3,
  description: 'Replace prototype categories with source-scoped membership and personal task state',
  up(db) {
    db.exec(`
      DROP TABLE conversation_category_members;
      DROP TABLE conversation_categories;
      CREATE TABLE conversation_categories (
        space_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        id TEXT NOT NULL,
        name TEXT NOT NULL,
        position INTEGER NOT NULL,
        normalized_name TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0,
        member_count INTEGER NOT NULL DEFAULT 0 CHECK (member_count >= 0),
        PRIMARY KEY (space_id, owner_id, id)
      );
      CREATE UNIQUE INDEX categories_by_name ON conversation_categories (space_id, owner_id, normalized_name);
      CREATE INDEX categories_by_position ON conversation_categories (space_id, owner_id, position, id);
      CREATE TABLE conversation_category_members (
        space_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        category_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('chat', 'app', 'team')),
        source_id TEXT NOT NULL CHECK (source_id <> '' AND (kind <> 'chat' OR source_id = space_id)),
        conversation_id TEXT NOT NULL CHECK (conversation_id <> ''),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (space_id, owner_id, kind, source_id, conversation_id),
        FOREIGN KEY (space_id, owner_id, category_id)
          REFERENCES conversation_categories (space_id, owner_id, id) ON DELETE CASCADE
      ) WITHOUT ROWID;
      CREATE INDEX category_members_by_group ON conversation_category_members (space_id, owner_id, category_id);
      CREATE INDEX category_members_by_source ON conversation_category_members (kind, source_id, conversation_id);
      CREATE TRIGGER category_member_added AFTER INSERT ON conversation_category_members BEGIN
        UPDATE conversation_categories SET member_count = member_count + 1
        WHERE space_id = NEW.space_id AND owner_id = NEW.owner_id AND id = NEW.category_id;
      END;
      CREATE TRIGGER category_member_removed AFTER DELETE ON conversation_category_members BEGIN
        UPDATE conversation_categories SET member_count = member_count - 1
        WHERE space_id = OLD.space_id AND owner_id = OLD.owner_id AND id = OLD.category_id;
      END;
      CREATE TRIGGER category_member_moved AFTER UPDATE OF category_id ON conversation_category_members BEGIN
        UPDATE conversation_categories SET member_count = member_count - 1
        WHERE space_id = OLD.space_id AND owner_id = OLD.owner_id AND id = OLD.category_id;
        UPDATE conversation_categories SET member_count = member_count + 1
        WHERE space_id = NEW.space_id AND owner_id = NEW.owner_id AND id = NEW.category_id;
      END;
      CREATE TABLE conversation_user_state (
        space_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('app', 'team')),
        source_id TEXT NOT NULL CHECK (source_id <> ''),
        conversation_id TEXT NOT NULL CHECK (conversation_id <> ''),
        pinned_at INTEGER,
        hidden_at INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (space_id, owner_id, kind, source_id, conversation_id),
        CHECK ((pinned_at IS NOT NULL AND hidden_at IS NULL) OR
               (kind = 'team' AND hidden_at IS NOT NULL AND pinned_at IS NULL))
      ) WITHOUT ROWID;
      CREATE INDEX category_state_by_source ON conversation_user_state (kind, source_id, conversation_id, owner_id);
      CREATE INDEX category_state_hidden ON conversation_user_state (space_id, owner_id, source_id) WHERE hidden_at IS NOT NULL;
    `)
  }
}]

function conflict(): never {
  throw Object.assign(new Error('Category changed'), { code: 'CATEGORY_CONFLICT' })
}

function categoryId(id: string) {
  if (!validId(id) || !/^[a-z\d-]+$/i.test(id)) throw new Error('Invalid category id')
  return id
}

function categoryName(raw: string) {
  const name = typeof raw === 'string' ? raw.trim() : ''
  if (!validId(name) || Array.from(name).length > 40) throw new Error('Invalid category name')
  return name
}

function reference(kind: CategoryRef['kind'], source: string, conversationId: string): CategoryRef {
  return kind === 'team' ? { kind, teamId: source, epochId: conversationId }
    : kind === 'app' ? { kind, appId: source, conversationId } : { kind, conversationId }
}

interface RefRow {
  kind: CategoryRef['kind']
  source_id: string
  conversation_id: string
}

interface MemberRow extends RefRow {
  category_id: string | null
  pinned: number
  hidden: number
}

function rowRef(row: RefRow) {
  return reference(row.kind, row.source_id, row.conversation_id)
}

function project(rows: MemberRow[], groups: Category[] = []): ConversationCategories {
  const result: ConversationCategories = { groups, byRow: Object.create(null) }
  for (const row of rows) {
    const ref = rowRef(row)
    const key = categoryRowKey(ref)
    if (row.category_id) result.byRow[key] = { categoryId: row.category_id, ref }
    if (row.pinned || row.hidden) {
      const states = result.states ??= Object.create(null)
      states[key] = { ref, pinned: !!row.pinned, hidden: !!row.hidden }
    }
  }
  return result
}

function boundedLimit(limit: number, max = 500) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > max) throw new Error('Invalid category limit')
  return limit
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 1024 && !!value.trim() && !/[\0\p{Surrogate}]/u.test(value)
}

function identity(space: string, ref: CategoryRef): [CategoryRef['kind'], string, string] {
  if (ref?.kind === 'team' && validId(ref.teamId) && validId(ref.epochId) && !ref.teamId.includes(':')) {
    return [ref.kind, ref.teamId, ref.epochId]
  }
  if ((ref?.kind === 'chat' || (ref?.kind === 'app' && validId(ref.appId))) &&
      validId(ref.conversationId) && !ref.conversationId.startsWith('team:')) {
    return [ref.kind, ref.kind === 'app' ? ref.appId : space, ref.conversationId]
  }
  throw new Error('Invalid category conversation reference')
}

function validateScope(space: string, owner: string) {
  if (!validId(space) || !validId(owner)) throw new Error('Invalid category scope')
}

export class ConversationCategoryStore {
  private readonly db

  constructor(private readonly manager: DatabaseManager) {
    this.db = manager.getAppDatabase()
    manager.runMigrations(this.db, 'conversation_categories', migrations)
  }

  read(space: string, owner: string, cursor?: string, limit = 200): ConversationCategories & { nextCursor?: string } {
    validateScope(space, owner)
    boundedLimit(limit)
    let after = ['', '', '']
    if (cursor !== undefined) {
      if (typeof cursor !== 'string' || cursor.length > 16384) throw new Error('Invalid category cursor')
      after = JSON.parse(cursor)
      if (!Array.isArray(after) || after.length !== 3 || !after.every(validId)) throw new Error('Invalid category cursor')
    }
    const groups = cursor ? [] : this.db.prepare<[string, string], Category>(`
      SELECT id, name, member_count AS count FROM conversation_categories
      WHERE space_id = ? AND owner_id = ? ORDER BY position, id
    `).all(space, owner)
    // Merge primary-key ranges before joining the page, so a pinned member occupies one slot.
    const rows = this.queryRows(`
      SELECT space_id, owner_id, kind, source_id, conversation_id FROM conversation_category_members
      WHERE space_id = ? AND owner_id = ? AND (kind, source_id, conversation_id) > (?, ?, ?)
      UNION
      SELECT space_id, owner_id, kind, source_id, conversation_id FROM conversation_user_state
      WHERE space_id = ? AND owner_id = ? AND (kind, source_id, conversation_id) > (?, ?, ?)
      ORDER BY space_id, owner_id, kind, source_id, conversation_id LIMIT ?
    `, [space, owner, ...after, space, owner, ...after, limit + 1])
    if (rows.length <= limit) return project(rows, groups)
    rows.pop()
    const last = rows[limit - 1]
    return { ...project(rows, groups), nextCursor: JSON.stringify([last.kind, last.source_id, last.conversation_id]) }
  }

  readRefs(space: string, owner: string, refs: CategoryRef[]): ConversationCategories {
    validateScope(space, owner)
    if (!refs.length) return project([])
    boundedLimit(refs.length)
    const keys = refs.map(ref => [space, owner, ...identity(space, ref)])
    return project(this.queryRows(`VALUES ${keys.map(() => '(?,?,?,?,?)').join()}`, keys.flat()))
  }

  private queryRows(query: string, params: unknown[]) {
    return this.db.prepare<unknown[], MemberRow>(`
      WITH page(space_id, owner_id, kind, source_id, conversation_id) AS MATERIALIZED (${query})
      SELECT p.kind, p.source_id, p.conversation_id, m.category_id,
             s.pinned_at IS NOT NULL AS pinned, s.hidden_at IS NOT NULL AS hidden
      FROM page p
      LEFT JOIN conversation_category_members m USING (space_id, owner_id, kind, source_id, conversation_id)
      LEFT JOIN conversation_user_state s USING (space_id, owner_id, kind, source_id, conversation_id)
      ORDER BY p.kind, p.source_id, p.conversation_id
    `).all(...params)
  }

  /** Stream only native exceptions to the default location; never materialize the full assignment list. */
  nativePlacements(space: string, owner: string) {
    validateScope(space, owner)
    return this.db.prepare<[string, string, string, string], RefRow & { category_id: string | null; pinned: number }>(`
      SELECT m.kind, m.source_id, m.conversation_id, m.category_id, s.pinned_at IS NOT NULL AS pinned
      FROM conversation_category_members m
      LEFT JOIN conversation_user_state s USING (space_id, owner_id, kind, source_id, conversation_id)
      WHERE m.space_id = ? AND m.owner_id = ? AND m.kind IN ('chat', 'app')
      UNION ALL
      SELECT s.kind, s.source_id, s.conversation_id, NULL, 1
      FROM conversation_user_state s
      LEFT JOIN conversation_category_members m USING (space_id, owner_id, kind, source_id, conversation_id)
      WHERE s.space_id = ? AND s.owner_id = ? AND s.kind = 'app' AND m.category_id IS NULL
    `).iterate(space, owner, space, owner)
  }

  readGroupRefs(space: string, owner: string, id: string, limit: number): CategoryRef[] {
    validateScope(space, owner)
    return this.db.prepare<unknown[], RefRow>(`
      SELECT kind, source_id, conversation_id FROM conversation_category_members
      WHERE space_id = ? AND owner_id = ? AND category_id = ? LIMIT ?
    `).all(space, owner, categoryId(id), boundedLimit(limit, 10000)).map(rowRef)
  }

  hiddenRefs(space: string, owner: string, teamId: string, limit: number, after = ''): CategoryRef[] {
    validateScope(space, owner)
    if (!validId(teamId)) throw new Error('Invalid team id')
    return this.db.prepare<unknown[], RefRow>(`
      SELECT kind, source_id, conversation_id FROM conversation_user_state
      WHERE space_id = ? AND owner_id = ? AND kind = 'team' AND source_id = ?
        AND hidden_at IS NOT NULL AND conversation_id > ? ORDER BY conversation_id LIMIT ?
    `).all(space, owner, teamId, after, boundedLimit(limit, 10000)).map(rowRef)
  }

  hiddenSpaces(owner: string, teamId: string, epochId: string): string[] {
    if (![owner, teamId, epochId].every(validId)) throw new Error('Invalid hidden task')
    return this.db.prepare<unknown[], { space_id: string }>(`
      SELECT space_id FROM conversation_user_state WHERE kind = 'team' AND source_id = ?
        AND conversation_id = ? AND owner_id = ? AND hidden_at IS NOT NULL
    `).all(teamId, epochId, owner).map(row => row.space_id)
  }

  apply(space: string, owner: string, patch: CategoryPatch): CategoryDelta {
    validateScope(space, owner)
    if (patch?.state !== undefined) {
      if (!patch.state || patch.edit !== undefined || patch.moves !== undefined || patch.undo) {
        throw new Error('Invalid category state patch')
      }
      const action = patch.state
      return this.manager.transaction(this.db, () => this.applyState(space, owner, action))
    }
    if (!patch || (!patch.edit && !patch.moves?.length) ||
        (patch.edit !== undefined && (!patch.edit || typeof patch.edit !== 'object')) ||
        (patch.moves !== undefined && !Array.isArray(patch.moves)) ||
        (patch.undo !== undefined && typeof patch.undo !== 'boolean') ||
        (patch.undo && patch.edit && patch.edit.type !== 'remove') ||
        (!patch.undo && patch.edit?.type === 'remove' && patch.moves?.length)) {
      throw new Error('Invalid category patch')
    }
    const { edit, moves, undo = false } = patch
    return this.manager.transaction(this.db, () => {
      const delta: CategoryDelta = {}
      if (edit && edit.type !== 'remove') {
        const change = this.editGroup(space, owner, edit)
        if (change) delta.edit = change
      }
      if (moves?.length) this.move(space, owner, moves, undo, delta)
      if (edit?.type === 'remove') {
        const id = categoryId(edit.id)
        const expectedName = categoryName(edit.expectedName)
        const { expectedCount } = edit
        if (!Number.isSafeInteger(expectedCount) || expectedCount < 0 || (undo && expectedCount !== 0)) {
          throw new Error('Invalid category membership count')
        }
        const removed = this.db.prepare(`
          DELETE FROM conversation_categories WHERE space_id = ? AND owner_id = ? AND id = ? AND name = ?
            AND member_count = ?
        `).run(space, owner, id, expectedName, expectedCount)
        if (removed.changes) delta.edit = { type: 'remove', id, expectedName, expectedCount }
        else if (!undo) conflict()
      }
      return delta
    })
  }

  private editGroup(space: string, owner: string, edit: Exclude<CategoryEdit, { type: 'remove' }>): CategoryEdit | undefined {
    const { type } = edit
    const now = Date.now()
    if (type === 'create' || type === 'rename') {
      const id = categoryId(type === 'create' ? edit.group?.id : edit.id)
      const name = categoryName(type === 'create' ? edit.group.name : edit.name)
      const normalized = normalizedName(name)
      if (this.db.prepare(`SELECT 1 FROM conversation_categories
        WHERE space_id = ? AND owner_id = ? AND normalized_name = ? AND id <> ?
      `).get(space, owner, normalized, id)) {
        throw Object.assign(new Error('Duplicate category name'), { code: 'CATEGORY_DUPLICATE' })
      }
      if (type === 'create') {
        const created = this.db.prepare(`
          INSERT INTO conversation_categories (space_id, owner_id, id, name, normalized_name, created_at, updated_at, position)
          SELECT ?, ?, ?, ?, ?, ?, ?, coalesce(max(position), -1) + 1 FROM conversation_categories
          WHERE space_id = ? AND owner_id = ? ON CONFLICT DO NOTHING
        `).run(space, owner, id, name, normalized, now, now, space, owner)
        if (!created.changes) conflict()
        return { type, group: { id, name } }
      }
      const expectedName = categoryName(edit.expectedName)
      const changed = this.db.prepare(`
        UPDATE conversation_categories SET name = ?, normalized_name = ?, updated_at = ?
        WHERE space_id = ? AND owner_id = ? AND id = ? AND name = ?
      `).run(name, normalized, now, space, owner, id, expectedName)
      if (!changed.changes) conflict()
      return name === expectedName ? undefined : { type, id, name, expectedName }
    }
    const id = categoryId(edit.id)
    if (type !== 'reorder') throw new Error('Invalid category edit')
    const targetId = categoryId(edit.targetId)
    const position = this.db.prepare<[string, string, string], { position: number }>(`
      SELECT position FROM conversation_categories WHERE space_id = ? AND owner_id = ? AND id = ?
    `)
    const from = position.get(space, owner, id)?.position
    const to = position.get(space, owner, targetId)?.position
    if (from === undefined || to === undefined) conflict()
    if (from === to) return
    this.db.prepare(`
      UPDATE conversation_categories SET updated_at = ?, position = CASE WHEN id = ? THEN ? ELSE position + ? END
      WHERE space_id = ? AND owner_id = ? AND position BETWEEN ? AND ?
    `).run(now, id, to, from < to ? -1 : 1, space, owner, Math.min(from, to), Math.max(from, to))
    return { type, id, targetId }
  }

  private applyState(space: string, owner: string, action: NonNullable<CategoryPatch['state']>): CategoryDelta {
    const { type } = action
    if (type === 'restoreAll') {
      const { teamId } = action
      if (!validId(teamId)) throw new Error('Invalid team id')
      const removed = this.db.prepare(`
        DELETE FROM conversation_user_state WHERE space_id = ? AND owner_id = ?
          AND source_id = ? AND hidden_at IS NOT NULL
      `).run(space, owner, teamId)
      return removed.changes ? { state: { type, teamId } } : {}
    }
    const key = identity(space, action.ref)
    const ref = reference(...key)
    let state: NonNullable<CategoryPatch['state']>
    if (type === 'pin' && typeof action.pinned === 'boolean' && ref.kind !== 'chat') {
      state = { type, ref, pinned: action.pinned }
    } else if ((type === 'hide' || type === 'restore') && ref.kind === 'team') {
      state = { type, ref }
    } else throw new Error('Invalid personal state action')

    const current = this.db.prepare<unknown[], { hidden: number }>(`
      SELECT hidden_at IS NOT NULL AS hidden FROM conversation_user_state
      WHERE space_id = ? AND owner_id = ? AND kind = ? AND source_id = ? AND conversation_id = ?
    `).get(space, owner, ...key)
    if (state.type === 'pin' && current?.hidden) conflict()
    if (state.type === 'restore' || (state.type === 'pin' && !state.pinned)) {
      if (!current || !!current.hidden !== (state.type === 'restore')) return {}
      this.db.prepare(`DELETE FROM conversation_user_state
        WHERE space_id = ? AND owner_id = ? AND kind = ? AND source_id = ? AND conversation_id = ?
      `).run(space, owner, ...key)
    } else {
      const hide = state.type === 'hide'
      if (current && !!current.hidden === hide) return {}
      const now = Date.now()
      this.db.prepare(`
        INSERT INTO conversation_user_state
          (space_id, owner_id, kind, source_id, conversation_id, pinned_at, hidden_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT DO UPDATE SET pinned_at = excluded.pinned_at, hidden_at = excluded.hidden_at, updated_at = excluded.updated_at
      `).run(space, owner, ...key, hide ? null : now, hide ? now : null, now)
    }
    return { state }
  }

  private move(space: string, owner: string, moves: CategoryMove[], undo: boolean, delta: CategoryDelta) {
    boundedLimit(moves.length)
    const seen = new Set<string>()
    const keys = moves.map(({ ref, expected, categoryId: target }) => {
      const key = identity(space, ref)
      const row = JSON.stringify(key)
      if (seen.has(row) || expected === target) throw new Error('Invalid category move')
      seen.add(row)
      if (expected !== null) categoryId(expected)
      if (target !== null) categoryId(target)
      return key
    })
    const now = Date.now()
    for (let start = 0; start < moves.length; start += 100) {
      const batch = moves.slice(start, start + 100)
      const eligible = this.db.prepare<unknown[], { idx: number }>(`
        WITH requested(idx, kind, source_id, conversation_id, expected, target) AS (
          VALUES ${batch.map(() => '(?,?,?,?,?,?)').join()}
        )
        SELECT r.idx FROM requested r
        LEFT JOIN conversation_category_members m ON m.space_id = ? AND m.owner_id = ?
          AND (m.kind, m.source_id, m.conversation_id) = (r.kind, r.source_id, r.conversation_id)
        LEFT JOIN conversation_user_state s ON s.space_id = ? AND s.owner_id = ?
          AND (s.kind, s.source_id, s.conversation_id) = (r.kind, r.source_id, r.conversation_id)
        LEFT JOIN conversation_categories c ON c.space_id = ? AND c.owner_id = ? AND c.id = r.target
        WHERE m.category_id IS r.expected AND s.hidden_at IS NULL AND (r.target IS NULL OR c.id IS NOT NULL)
        ORDER BY r.idx
      `).all(...batch.flatMap((move, i) => [start + i, ...keys[start + i], move.expected, move.categoryId]),
        space, owner, space, owner, space, owner)
      const skipped = batch.length - eligible.length
      if (skipped && !undo) conflict()
      if (skipped) delta.skipped = (delta.skipped ?? 0) + skipped
      const removed: string[][] = []
      const assigned: (string | number)[][] = []
      for (const { idx } of eligible) {
        const key = keys[idx]
        const target = moves[idx].categoryId
        if (target === null) removed.push([space, owner, ...key])
        else assigned.push([space, owner, ...key, target, now, now])
        ;(delta.moves ??= []).push({ ref: reference(...key), categoryId: target })
      }
      if (removed.length) this.db.prepare(`
        DELETE FROM conversation_category_members WHERE (space_id, owner_id, kind, source_id, conversation_id)
          IN (VALUES ${removed.map(() => '(?,?,?,?,?)').join()})
      `).run(...removed.flat())
      if (assigned.length) this.db.prepare(`
        INSERT INTO conversation_category_members
          (space_id, owner_id, kind, source_id, conversation_id, category_id, created_at, updated_at)
        VALUES ${assigned.map(() => '(?,?,?,?,?,?,?,?)').join()}
        ON CONFLICT DO UPDATE SET category_id = excluded.category_id, updated_at = excluded.updated_at
      `).run(...assigned.flat())
    }
  }

  deleteSpace(space: string): void {
    if (!validId(space)) throw new Error('Invalid space id')
    this.manager.transaction(this.db, () => {
      this.db.prepare('DELETE FROM conversation_categories WHERE space_id = ?').run(space)
      this.db.prepare('DELETE FROM conversation_user_state WHERE space_id = ?').run(space)
    })
  }

  deleteConversation(space: string, conversationId: string): boolean {
    if (!validId(space) || !validId(conversationId)) throw new Error('Invalid conversation scope')
    return this.db.prepare(`
      DELETE FROM conversation_category_members WHERE kind = 'chat' AND source_id = ? AND conversation_id = ?
    `).run(space, conversationId).changes > 0
  }

  sourceSpaces(kind: 'team' | 'app', sourceId: string): string[] {
    if (!validId(sourceId)) throw new Error('Invalid source id')
    return this.db.prepare<unknown[], { space_id: string }>(`
      SELECT space_id FROM conversation_category_members WHERE kind = ? AND source_id = ?
      UNION SELECT space_id FROM conversation_user_state WHERE kind = ? AND source_id = ?
    `).all(kind, sourceId, kind, sourceId).map(row => row.space_id)
  }

  deleteTeam(teamId: string): string[] {
    return this.deleteSource('team', teamId)
  }

  deleteApp(appId: string): string[] {
    return this.deleteSource('app', appId)
  }

  deleteTask(teamId: string, epochId: string): string[] {
    if (!validId(epochId)) throw new Error('Invalid task id')
    return this.deleteSource('team', teamId, epochId)
  }

  deleteAppConversation(appId: string, conversationId: string): string[] {
    if (!validId(conversationId)) throw new Error('Invalid conversation id')
    return this.deleteSource('app', appId, conversationId)
  }

  private deleteSource(kind: 'team' | 'app', sourceId: string, target?: string): string[] {
    if (!validId(sourceId)) throw new Error('Invalid source id')
    return this.manager.transaction(this.db, () => {
      const spaces = new Set<string>()
      for (const table of ['conversation_category_members', 'conversation_user_state']) {
        const removed = this.db.prepare<unknown[], { space_id: string }>(`
          DELETE FROM ${table} WHERE kind = ? AND source_id = ? ${target ? 'AND conversation_id = ?' : ''}
          RETURNING space_id
        `).iterate(kind, sourceId, ...(target ? [target] : []))
        for (const row of removed) spaces.add(row.space_id)
      }
      return [...spaces]
    })
  }
}
