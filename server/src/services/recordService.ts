import type { Pool } from '../db/pool.js';
import type { SseHub } from '../events/sseHub.js';
import {
  type ConflictService,
  lockPendingConflicts,
  lockRecord,
  recheckPending,
  type SiblingChanges,
} from './conflictService.js';
import { isSameRecord, type RecordFields } from './differ.js';

export interface RecordView extends RecordFields {
  id: number;
  version: number;
  updatedAt: string;
  updatedBy: string | null;
  hasPendingConflict: boolean;
}

export const RECORD_VIEW_SQL = `
  SELECT r.id, r.post_id AS "postId", r.name, r.email, r.body, r.version,
         r.updated_at AS "updatedAt", r.updated_by AS "updatedBy",
         EXISTS (SELECT 1 FROM conflicts c
                 WHERE c.record_id = r.id AND c.status = 'pending')
           AS "hasPendingConflict"
  FROM records r`;

/**
 * saved     - the edit was applied (version bumped)
 * unchanged - the values already match; nothing written, no broadcast
 * stale     - someone changed the record after this user loaded it
 * not_found - no such record
 */
export type EditResult =
  | { result: 'saved' | 'unchanged'; record: RecordView }
  | { result: 'stale'; current: RecordView }
  | { result: 'not_found' };

/**
 * Inline edits (DESIGN.md §5a). Same lock order and version rule as
 * conflict resolution: lock the record, then its pending conflicts, and
 * apply only if the record is still at the version the user loaded.
 */
export class RecordService {
  constructor(
    private readonly pool: Pool,
    private readonly hub: SseHub,
    private readonly conflicts: ConflictService,
  ) {}

  async get(id: number): Promise<RecordView | null> {
    const { rows } = await this.pool.query<RecordView>(`${RECORD_VIEW_SQL} WHERE r.id = $1`, [id]);
    return rows[0] ?? null;
  }

  async edit(
    id: number,
    fields: RecordFields,
    expectedVersion: number,
    clientId: string,
  ): Promise<EditResult> {
    const client = await this.pool.connect();
    let outcome: 'saved' | 'unchanged' | 'stale' | 'not_found';
    let siblings: SiblingChanges = { superseded: [], updated: [] };
    try {
      await client.query('BEGIN');
      const record = await lockRecord(client, id);
      if (!record) {
        outcome = 'not_found';
      } else if (isSameRecord(record, fields)) {
        // Checked before the version: if the values already match, there is
        // nothing to overwrite, whatever version the user loaded.
        outcome = 'unchanged';
      } else if (record.version !== expectedVersion) {
        outcome = 'stale';
      } else {
        const { rows } = await client.query<RecordFields & { version: number }>(
          `UPDATE records SET post_id = $2, name = $3, email = $4, body = $5,
                  version = version + 1, updated_at = now(), updated_by = $6
           WHERE id = $1
           RETURNING post_id AS "postId", name, email, body, version`,
          [id, fields.postId, fields.name, fields.email, fields.body, clientId],
        );
        const pending = await lockPendingConflicts(client, id);
        siblings = await recheckPending(client, rows[0]!, pending, clientId);
        outcome = 'saved';
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    if (outcome === 'not_found') return { result: 'not_found' };
    const view = (await this.get(id))!;
    if (outcome === 'stale') return { result: 'stale', current: view };
    if (outcome === 'saved') {
      this.hub.broadcast('records:changed', { source: 'edit', ids: [id], by: clientId });
      await this.conflicts.broadcastSiblings(id, siblings, clientId);
    }
    return { result: outcome, record: view };
  }
}
