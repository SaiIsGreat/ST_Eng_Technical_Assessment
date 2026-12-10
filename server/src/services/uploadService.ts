import { randomUUID } from 'node:crypto';
import type { SseHub } from '../events/sseHub.js';
import type { Pool } from '../db/pool.js';
import type { CsvReadResult, RejectedRow, ValidRow } from './csvParser.js';
import { isSameRecord, toFields, type RecordFields } from './differ.js';

export const BATCH_SIZE = 500;

export interface UploadCounts {
  inserted: number;
  unchanged: number;
  conflicted: number;
  alreadyPending: number;
}

export interface StartedUpload {
  uploadId: string;
  /** Resolves when every row is written (or the upload is marked failed). */
  done: Promise<void>;
}

interface ExistingRow extends RecordFields {
  id: number;
  version: number;
}

/**
 * Writes a validated file to the database (DESIGN.md §4).
 *
 * Every valid row is one of:
 *   - new id                → inserted
 *   - same values as stored → unchanged (skipped)
 *   - different values      → staged in `conflicts`; `records` untouched
 *   - same change already pending from an earlier upload → skipped
 *
 * New rows commit even when others conflict: one disputed row shouldn't
 * block the rest.
 */
export class UploadService {
  constructor(
    private readonly pool: Pool,
    private readonly hub: SseHub,
    private readonly batchSize = BATCH_SIZE,
  ) {}

  async start(filename: string, clientId: string, parsed: CsvReadResult): Promise<StartedUpload> {
    const uploadId = randomUUID();
    const total = parsed.totalRows;

    await this.pool.query(
      `INSERT INTO uploads (id, filename, client_id, status, total_rows, invalid, errors)
       VALUES ($1, $2, $3, 'processing', $4, $5, $6)`,
      [
        uploadId,
        filename,
        clientId,
        total,
        parsed.rejected.length,
        JSON.stringify({
          ...parsed.report,
          warnings: parsed.warnings,
          header: parsed.header.original,
        }),
      ],
    );
    await this.saveRejected(uploadId, parsed.rejected);

    this.hub.broadcast('upload:started', {
      uploadId,
      filename,
      clientId,
      total,
      invalid: parsed.rejected.length,
    });

    const done = this.process(uploadId, filename, clientId, parsed).catch(async (err: Error) => {
      console.error(`Upload ${uploadId} failed:`, err);
      await this.pool
        .query(`UPDATE uploads SET status = 'failed', failure_message = $2 WHERE id = $1`, [
          uploadId,
          err.message,
        ])
        .catch(() => {});
      this.hub.broadcast('upload:failed', { uploadId, clientId, message: err.message });
    });
    return { uploadId, done };
  }

  private async process(
    uploadId: string,
    filename: string,
    clientId: string,
    parsed: CsvReadResult,
  ): Promise<void> {
    const counts: UploadCounts = { inserted: 0, unchanged: 0, conflicted: 0, alreadyPending: 0 };
    const rows = parsed.valid;
    const invalid = parsed.rejected.length;

    for (let i = 0; i < rows.length; i += this.batchSize) {
      const batch = await this.writeBatch(uploadId, clientId, rows.slice(i, i + this.batchSize));
      counts.inserted += batch.inserted;
      counts.unchanged += batch.unchanged;
      counts.conflicted += batch.conflicted;
      counts.alreadyPending += batch.alreadyPending;

      await this.pool.query(
        `UPDATE uploads SET inserted = $2, unchanged = $3, conflicted = $4, already_pending = $5
         WHERE id = $1`,
        [uploadId, counts.inserted, counts.unchanged, counts.conflicted, counts.alreadyPending],
      );
      this.hub.broadcast('upload:progress', {
        uploadId,
        clientId,
        processed: Math.min(i + this.batchSize, rows.length) + invalid,
        total: parsed.totalRows,
      });
    }

    await this.pool.query(`UPDATE uploads SET status = 'completed' WHERE id = $1`, [uploadId]);

    if (counts.inserted > 0) {
      this.hub.broadcast('records:changed', { source: 'upload', uploadId, by: clientId });
    }
    if (counts.conflicted > 0) {
      this.hub.broadcast('conflict:detected', {
        uploadId,
        filename,
        by: clientId,
        count: counts.conflicted,
      });
    }
    this.hub.broadcast('upload:completed', {
      uploadId,
      filename,
      clientId,
      total: parsed.totalRows,
      invalid,
      ...counts,
      warnings: parsed.warnings,
    });
  }

  /**
   * One transaction per batch. Safe when two uploads touch the same ids at
   * the same time:
   *   1. INSERT ... ON CONFLICT DO NOTHING: for a brand-new id the first
   *      upload wins; the second waits for it, then finds the row existing.
   *   2. SELECT ... FOR UPDATE locks the existing rows while we compare, so
   *      a concurrent resolve or edit can't change them mid-comparison.
   * Rows are handled in id order in both steps, so two batches always take
   * locks in the same order and can't deadlock.
   */
  private async writeBatch(
    uploadId: string,
    clientId: string,
    rows: ValidRow[],
  ): Promise<UploadCounts> {
    const sorted = [...rows].sort((a, b) => a.record.id - b.record.id);
    const counts: UploadCounts = { inserted: 0, unchanged: 0, conflicted: 0, alreadyPending: 0 };
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const inserted = await client.query<{ id: number }>(
        `INSERT INTO records (id, post_id, name, email, body, updated_by, source_upload_id)
         SELECT u.id, u.post_id, u.name, u.email, u.body, $6, $7
         FROM unnest($1::int[], $2::int[], $3::text[], $4::text[], $5::text[])
              AS u(id, post_id, name, email, body)
         ORDER BY u.id
         ON CONFLICT (id) DO NOTHING
         RETURNING id`,
        [
          sorted.map((r) => r.record.id),
          sorted.map((r) => r.record.postId),
          sorted.map((r) => r.record.name),
          sorted.map((r) => r.record.email),
          sorted.map((r) => r.record.body),
          clientId,
          uploadId,
        ],
      );
      counts.inserted = inserted.rowCount ?? 0;
      const insertedIds = new Set(inserted.rows.map((r) => r.id));
      const others = sorted.filter((r) => !insertedIds.has(r.record.id));

      if (others.length > 0) {
        const ids = others.map((r) => r.record.id);
        const existing = await client.query<ExistingRow>(
          `SELECT id, post_id AS "postId", name, email, body, version
           FROM records WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE`,
          [ids],
        );
        const current = new Map(existing.rows.map((r) => [r.id, r]));

        const pending = await client.query<{ record_id: number; incoming: RecordFields }>(
          `SELECT record_id, incoming FROM conflicts
           WHERE status = 'pending' AND record_id = ANY($1::int[])`,
          [ids],
        );
        const pendingByRecord = new Map<number, RecordFields[]>();
        for (const p of pending.rows) {
          const list = pendingByRecord.get(p.record_id) ?? [];
          list.push(p.incoming);
          pendingByRecord.set(p.record_id, list);
        }

        const toStage: { id: number; incoming: RecordFields; baseVersion: number }[] = [];
        for (const { record } of others) {
          const row = current.get(record.id);
          if (!row) {
            // Can't happen: the insert skipped it, so it exists and we hold its lock.
            throw new Error(`Record ${record.id} vanished during upload`);
          }
          if (isSameRecord(row, record)) {
            counts.unchanged++;
          } else if (pendingByRecord.get(record.id)?.some((p) => isSameRecord(p, record))) {
            counts.alreadyPending++;
          } else {
            toStage.push({ id: record.id, incoming: toFields(record), baseVersion: row.version });
          }
        }

        if (toStage.length > 0) {
          await client.query(
            `INSERT INTO conflicts (record_id, upload_id, incoming, base_version)
             SELECT u.record_id, $1, u.incoming, u.base_version
             FROM unnest($2::int[], $3::jsonb[], $4::int[]) AS u(record_id, incoming, base_version)`,
            [
              uploadId,
              toStage.map((s) => s.id),
              toStage.map((s) => JSON.stringify(s.incoming)),
              toStage.map((s) => s.baseVersion),
            ],
          );
          counts.conflicted = toStage.length;
        }
      }

      await client.query('COMMIT');
      return counts;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  private async saveRejected(uploadId: string, rejected: RejectedRow[]): Promise<void> {
    for (let i = 0; i < rejected.length; i += this.batchSize) {
      const batch = rejected.slice(i, i + this.batchSize);
      await this.pool.query(
        `INSERT INTO upload_rejected_rows (upload_id, row_number, raw, error)
         SELECT $1, u.line, u.raw, u.error
         FROM unnest($2::int[], $3::jsonb[], $4::text[]) AS u(line, raw, error)`,
        [
          uploadId,
          batch.map((r) => r.line),
          batch.map((r) => JSON.stringify(r.cells)),
          batch.map((r) => r.errors.map((e) => e.message).join('; ')),
        ],
      );
    }
  }
}
