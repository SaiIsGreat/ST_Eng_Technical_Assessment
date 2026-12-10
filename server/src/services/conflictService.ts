import type { PoolClient } from 'pg';
import type { Pool } from '../db/pool.js';
import type { SseHub } from '../events/sseHub.js';
import { changedFields, isSameRecord, type DiffField, type RecordFields } from './differ.js';

export type Choice = 'current' | 'incoming';
export type ConflictStatus = 'pending' | 'kept_current' | 'took_incoming' | 'superseded';

export interface ConflictView {
  id: number;
  recordId: number;
  uploadId: string;
  filename: string;
  uploadedBy: string;
  status: ConflictStatus;
  current: RecordFields;
  /** Send this back as expectedVersion when resolving. */
  currentVersion: number;
  incoming: RecordFields;
  /** Record version when the upload detected the conflict. */
  baseVersion: number;
  changedFields: DiffField[];
  resolvedBy: string | null;
  resolvedAt: string | null;
  createdAt: string;
}

/**
 * resolved         - applied as asked
 * superseded       - the record already equals the incoming values
 * stale            - the record changed since the diff was shown; nothing was
 *                    applied and the conflict is still pending
 * already_resolved - someone else resolved it first
 */
export type ResolveResult = 'resolved' | 'superseded' | 'stale' | 'already_resolved';

export interface ResolveOutcome {
  result: ResolveResult;
  conflict: ConflictView;
}

export interface BulkOutcome {
  resolved: number;
  superseded: number;
  stale: number;
  alreadyResolved: number;
}

const VIEW_SQL = `
  SELECT c.id, c.record_id AS "recordId", c.upload_id AS "uploadId",
         u.filename, u.client_id AS "uploadedBy", c.status,
         json_build_object('postId', r.post_id, 'name', r.name,
                           'email', r.email, 'body', r.body) AS current,
         r.version AS "currentVersion",
         c.incoming, c.base_version AS "baseVersion",
         c.resolved_by AS "resolvedBy", c.resolved_at AS "resolvedAt",
         c.created_at AS "createdAt"
  FROM conflicts c
  JOIN records r ON r.id = c.record_id
  JOIN uploads u ON u.id = c.upload_id`;

type ViewRow = Omit<ConflictView, 'changedFields'>;

function toView(row: ViewRow): ConflictView {
  return { ...row, changedFields: changedFields(row.current, row.incoming) };
}

export interface LockedRecord extends RecordFields {
  version: number;
}

export interface LockedConflict {
  id: number;
  upload_id: string;
  incoming: RecordFields;
  base_version: number;
}


export interface SiblingChanges {
  /** Closed because the record now equals their incoming values. */
  superseded: { id: number; uploadId: string }[];
  /** Still pending, but their diff changed because the record did. */
  updated: number[];
}

interface CoreOutcome {
  result: ResolveResult;
  recordId: number;
  recordChanged: boolean;
  siblings: SiblingChanges;
}

const NO_SIBLINGS: SiblingChanges = { superseded: [], updated: [] };

/**
 * Conflict resolution (DESIGN.md §5).
 *
 * Locking order is always: the record row first, then its pending conflict
 * rows in id order. Uploads and inline edits lock the record first too, so
 * no two operations can wait on each other in a cycle.
 */
export class ConflictService {
  constructor(
    private readonly pool: Pool,
    private readonly hub: SseHub,
  ) {}

  async list(opts: {
    page: number;
    pageSize: number;
    uploadId?: string;
  }): Promise<{ items: ConflictView[]; total: number }> {
    const params: unknown[] = [];
    let where = `c.status = 'pending'`;
    if (opts.uploadId) {
      params.push(opts.uploadId);
      where += ` AND c.upload_id = $1`;
    }
    const countParams = [...params];
    params.push(opts.pageSize, (opts.page - 1) * opts.pageSize);
    const [items, total] = await Promise.all([
      this.pool.query<ViewRow>(
        `${VIEW_SQL} WHERE ${where} ORDER BY c.created_at, c.id
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      ),
      this.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM conflicts c WHERE ${where}`,
        countParams,
      ),
    ]);
    return { items: items.rows.map(toView), total: total.rows[0]!.n };
  }

  async get(id: number): Promise<ConflictView | null> {
    const { rows } = await this.pool.query<ViewRow>(`${VIEW_SQL} WHERE c.id = $1`, [id]);
    return rows[0] ? toView(rows[0]) : null;
  }

  /**
   * Resolves one conflict and tells every tab. Null if it doesn't exist.
   *
   * expectedVersion is the record version the user was shown. Taking the
   * incoming values only goes ahead if the record is still at that version,
   * so nobody overwrites a change they haven't seen.
   */
  async resolve(
    id: number,
    choice: Choice,
    clientId: string,
    expectedVersion?: number,
  ): Promise<ResolveOutcome | null> {
    const core = await this.resolveCore(id, choice, clientId, expectedVersion);
    if (!core) return null;
    const view = (await this.get(id))!;

    if (core.result === 'resolved' || core.result === 'superseded') {
      this.hub.broadcast('conflict:resolved', {
        id,
        recordId: core.recordId,
        uploadId: view.uploadId,
        status: view.status,
        by: clientId,
      });
    }
    // A stale result changes nothing, so there's nothing to broadcast: other
    // tabs already got conflict:updated when the record changed, and the
    // requester gets the fresh diff in the response.
    if (core.recordChanged) {
      this.hub.broadcast('records:changed', { source: 'resolve', ids: [core.recordId], by: clientId });
    }
    await this.broadcastSiblings(core.recordId, core.siblings, clientId);
    return { result: core.result, conflict: view };
  }

  /**
   * Applies one choice to every pending conflict from an upload. Each
   * conflict goes through the same rules as a single resolve, in its own
   * transaction. "Take all incoming" uses the version from when the upload
   * detected each conflict, so it never overwrites a record that changed
   * after that: those come back as stale for individual review. One summary
   * event replaces hundreds of per-conflict events; tabs refetch.
   */
  async resolveAll(uploadId: string, choice: Choice, clientId: string): Promise<BulkOutcome> {
    const { rows } = await this.pool.query<{ id: number }>(
      `SELECT id FROM conflicts WHERE upload_id = $1 AND status = 'pending' ORDER BY record_id, id`,
      [uploadId],
    );
    const totals: BulkOutcome = { resolved: 0, superseded: 0, stale: 0, alreadyResolved: 0 };
    let recordsChanged = false;
    for (const { id } of rows) {
      const core = await this.resolveCore(id, choice, clientId);
      if (!core) continue;
      recordsChanged ||= core.recordChanged;
      if (core.result === 'already_resolved') totals.alreadyResolved++;
      else totals[core.result]++;
    }
    if (rows.length > 0) {
      this.hub.broadcast('conflict:bulk-resolved', { uploadId, choice, by: clientId, ...totals });
      if (recordsChanged) {
        this.hub.broadcast('records:changed', { source: 'resolve', uploadId, by: clientId });
      }
    }
    return totals;
  }

  /** The transaction for one resolve. Broadcasts nothing. */
  private async resolveCore(
    id: number,
    choice: Choice,
    clientId: string,
    expectedVersion?: number,
  ): Promise<CoreOutcome | null> {
    const found = await this.pool.query<{ record_id: number }>(
      'SELECT record_id FROM conflicts WHERE id = $1',
      [id],
    );
    const recordId = found.rows[0]?.record_id;
    if (recordId === undefined) return null;

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const record = await lockRecord(client, recordId);
      // conflicts.record_id references records(id) and records are never
      // deleted, so this would mean a broken database.
      if (!record) throw new Error(`Record ${recordId} for conflict ${id} not found`);
      const pending = await lockPendingConflicts(client, recordId);
      const conflict = pending.find((c) => c.id === id);
      const done = (result: ResolveResult, recordChanged = false, siblings = NO_SIBLINGS) => ({
        result,
        recordId,
        recordChanged,
        siblings,
      });

      let outcome: CoreOutcome;
      if (!conflict) {
        // Status was checked under the lock, so a double click or two tabs
        // clicking together can't both get here: the second sees it resolved.
        outcome = done('already_resolved');
      } else if (choice === 'current') {
        await markResolved(client, id, 'kept_current', clientId);
        outcome = done('resolved');
      } else if (isSameRecord(record, conflict.incoming)) {
        await markResolved(client, id, 'superseded', clientId);
        outcome = done('superseded');
      } else if (record.version !== (expectedVersion ?? conflict.base_version)) {
        // The record changed after the user saw this diff (another conflict
        // was resolved, or someone edited it). Never overwrite blindly: send
        // the fresh diff back so they decide against the real current values.
        outcome = done('stale');
      } else {
        const updated = await applyIncoming(client, recordId, conflict.incoming, clientId);
        await markResolved(client, id, 'took_incoming', clientId);
        const others = pending.filter((c) => c.id !== id);
        outcome = done('resolved', true, await recheckPending(client, updated, others, clientId));
      }
      await client.query('COMMIT');
      return outcome;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /** Tells tabs about sibling conflicts that a record change closed or re-based. */
  async broadcastSiblings(recordId: number, s: SiblingChanges, clientId: string): Promise<void> {
    for (const c of s.superseded) {
      this.hub.broadcast('conflict:resolved', {
        id: c.id,
        recordId,
        uploadId: c.uploadId,
        status: 'superseded',
        by: clientId,
      });
    }
    for (const id of s.updated) {
      const view = await this.get(id);
      if (view) this.hub.broadcast('conflict:updated', view);
    }
  }
}

// ---------------------------------------------------------------- shared steps
// Exported so inline edits (PATCH /api/records/:id) follow the same rules.

/** Locks a record for the rest of the transaction. Null if it doesn't exist. */
export async function lockRecord(
  client: PoolClient,
  recordId: number,
): Promise<LockedRecord | null> {
  const { rows } = await client.query<LockedRecord>(
    `SELECT post_id AS "postId", name, email, body, version
     FROM records WHERE id = $1 FOR UPDATE`,
    [recordId],
  );
  return rows[0] ?? null;
}

/** Call after lockRecord, to keep the record-then-conflicts lock order. */
export async function lockPendingConflicts(
  client: PoolClient,
  recordId: number,
): Promise<LockedConflict[]> {
  const { rows } = await client.query<LockedConflict>(
    `SELECT id, upload_id, incoming, base_version FROM conflicts
     WHERE record_id = $1 AND status = 'pending' ORDER BY id FOR UPDATE`,
    [recordId],
  );
  return rows;
}

async function markResolved(
  client: PoolClient,
  id: number,
  status: Exclude<ConflictStatus, 'pending'>,
  clientId: string,
): Promise<void> {
  await client.query(
    `UPDATE conflicts SET status = $2, resolved_by = $3, resolved_at = now() WHERE id = $1`,
    [id, status, clientId],
  );
}

async function applyIncoming(
  client: PoolClient,
  recordId: number,
  incoming: RecordFields,
  clientId: string,
): Promise<LockedRecord> {
  const { rows } = await client.query<LockedRecord>(
    `UPDATE records SET post_id = $2, name = $3, email = $4, body = $5,
            version = version + 1, updated_at = now(), updated_by = $6
     WHERE id = $1
     RETURNING post_id AS "postId", name, email, body, version`,
    [recordId, incoming.postId, incoming.name, incoming.email, incoming.body, clientId],
  );
  return rows[0]!;
}

/**
 * After a record changes, re-checks its other pending conflicts (DESIGN.md
 * §5 rule 5): one whose incoming values now equal the record is closed as
 * superseded; the rest stay pending and are reported so every tab can
 * refresh their diff against the new values.
 */
export async function recheckPending(
  client: PoolClient,
  record: LockedRecord,
  pending: LockedConflict[],
  clientId: string,
): Promise<SiblingChanges> {
  const out: SiblingChanges = { superseded: [], updated: [] };
  for (const c of pending) {
    if (isSameRecord(record, c.incoming)) {
      await markResolved(client, c.id, 'superseded', clientId);
      out.superseded.push({ id: c.id, uploadId: c.upload_id });
    } else {
      out.updated.push(c.id);
    }
  }
  return out;
}
