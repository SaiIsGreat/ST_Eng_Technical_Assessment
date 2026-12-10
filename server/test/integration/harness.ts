import request from 'supertest';
import { createApp } from '../../src/app.js';
import { createPool, type Pool } from '../../src/db/pool.js';
import { SseHub } from '../../src/events/sseHub.js';
import { ConflictService } from '../../src/services/conflictService.js';
import { RecordService } from '../../src/services/recordService.js';
import { UploadService } from '../../src/services/uploadService.js';
import { TEST_DATABASE_URL } from './env.js';

export interface SentEvent {
  event: string;
  data: Record<string, unknown>;
}

/** An SseHub that also records what it broadcast, for assertions. */
export class RecordingHub extends SseHub {
  readonly sent: SentEvent[] = [];
  constructor() {
    super(0);
  }
  override broadcast(event: string, data: unknown): void {
    this.sent.push({ event, data: data as Record<string, unknown> });
    super.broadcast(event, data);
  }
  of(event: string, uploadId?: string): SentEvent[] {
    return this.sent.filter(
      (e) => e.event === event && (uploadId === undefined || e.data.uploadId === uploadId),
    );
  }
}

export function createHarness(batchSize?: number) {
  const pool = createPool(TEST_DATABASE_URL, () => {});
  const hub = new RecordingHub();
  const uploads = new UploadService(pool, hub, batchSize);
  const conflicts = new ConflictService(pool, hub);
  const records = new RecordService(pool, hub, conflicts);
  const app = createApp({ pool, hub, uploads, conflicts, records });
  return { pool, hub, uploads, conflicts, records, app };
}

export async function resetDb(pool: Pool): Promise<void> {
  await pool.query(
    'TRUNCATE conflicts, upload_rejected_rows, records, uploads RESTART IDENTITY CASCADE',
  );
}

export const HEADER = 'postId,id,name,email,body';

export function csvOf(rows: string[], header = HEADER): Buffer {
  return Buffer.from([header, ...rows].join('\n') + '\n');
}

export function row(id: number, name = `name ${id}`, postId = 1, body = `body ${id}`): string {
  return `${postId},${id},${name},user${id}@example.com,${body}`;
}

export function postCsv(
  app: ReturnType<typeof createApp>,
  file: Buffer,
  filename = 'data.csv',
  clientId = 'tab-a',
) {
  return request(app)
    .post('/api/uploads')
    .set('X-Client-Id', clientId)
    .attach('file', file, { filename, contentType: 'text/csv' });
}

/** Polls GET /api/uploads/:id until the upload leaves 'processing'. */
export async function waitForUpload(
  app: ReturnType<typeof createApp>,
  uploadId: string,
  timeoutMs = 10_000,
) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await request(app).get(`/api/uploads/${uploadId}`);
    if (res.status !== 200) throw new Error(`GET upload returned ${res.status}`);
    if (res.body.status !== 'processing') return res.body;
    if (Date.now() > deadline) throw new Error(`Upload ${uploadId} still processing`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Uploads a file and waits for it to finish; returns the final upload row. */
export async function uploadAndWait(
  app: ReturnType<typeof createApp>,
  file: Buffer,
  filename?: string,
  clientId?: string,
) {
  const res = await postCsv(app, file, filename, clientId);
  if (res.status !== 202) throw new Error(`Upload rejected: ${res.status} ${JSON.stringify(res.body)}`);
  return waitForUpload(app, res.body.uploadId);
}
