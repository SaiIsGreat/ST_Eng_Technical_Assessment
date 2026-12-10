import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { readCsv } from '../../src/services/csvParser.js';
import {
  createHarness,
  csvOf,
  HEADER,
  postCsv,
  resetDb,
  row,
  uploadAndWait,
  waitForUpload,
} from './harness.js';

const SAMPLE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../data.csv');

const h = createHarness();
afterAll(() => h.pool.end());
beforeEach(async () => {
  await resetDb(h.pool);
  h.hub.sent.length = 0;
});

async function count(table: string, where = 'TRUE'): Promise<number> {
  const { rows } = await h.pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`);
  return rows[0].n;
}

describe('POST /api/uploads with the sample file', () => {
  it('imports all 500 rows from data.csv', async () => {
    const res = await postCsv(h.app, await readFile(SAMPLE));
    expect(res.status).toBe(202);
    expect(res.body).toEqual({
      uploadId: expect.any(String),
      total: 500,
      invalid: 0,
      warnings: [],
    });

    const upload = await waitForUpload(h.app, res.body.uploadId);
    expect(upload).toMatchObject({
      status: 'completed',
      filename: 'data.csv',
      clientId: 'tab-a',
      total: 500,
      inserted: 500,
      unchanged: 0,
      conflicted: 0,
      invalid: 0,
    });
    expect(await count('records')).toBe(500);

    const first = await h.pool.query('SELECT * FROM records WHERE id = 1');
    expect(first.rows[0]).toMatchObject({
      post_id: 1,
      email: 'Eliseo@gardner.biz',
      version: 1,
      updated_by: 'tab-a',
      source_upload_id: res.body.uploadId,
    });
    expect(first.rows[0].body).toContain('\\ntempora');
  });

  it('broadcasts started, progress, records:changed and completed, but no conflicts', async () => {
    const { uploadId } = (await postCsv(h.app, await readFile(SAMPLE))).body;
    await waitForUpload(h.app, uploadId);
    expect(h.hub.sent.map((e) => e.event)).toEqual([
      'upload:started',
      'upload:progress',
      'records:changed',
      'upload:completed',
    ]);
    expect(h.hub.of('upload:completed')[0]!.data).toMatchObject({
      uploadId,
      clientId: 'tab-a',
      inserted: 500,
      conflicted: 0,
    });
  });

  it('treats re-uploading the same file as a no-op', async () => {
    const file = await readFile(SAMPLE);
    await uploadAndWait(h.app, file);
    h.hub.sent.length = 0;

    const second = await uploadAndWait(h.app, file, 'data.csv', 'tab-b');
    expect(second).toMatchObject({ inserted: 0, unchanged: 500, conflicted: 0 });
    expect(await count('conflicts')).toBe(0);
    expect(h.hub.of('records:changed')).toEqual([]);
    expect(h.hub.of('conflict:detected')).toEqual([]);
  });
});

describe('conflict detection', () => {
  beforeEach(async () => {
    await uploadAndWait(h.app, csvOf([1, 2, 3, 4, 5, 6].map((id) => row(id))));
    h.hub.sent.length = 0;
  });

  it('stages changed rows as conflicts, inserts new ones, skips identical ones', async () => {
    const upload = await uploadAndWait(
      h.app,
      csvOf([
        row(1), // identical
        row(2, 'renamed'), // name changed
        row(3, 'name 3', 9), // postId changed
        row(4, 'name 4', 1, 'new body'), // body changed
        row(7), // new
        row(8), // new
      ]),
      'edits.csv',
      'tab-b',
    );
    expect(upload).toMatchObject({ inserted: 2, unchanged: 1, conflicted: 3, alreadyPending: 0 });

    // Existing records are untouched until someone resolves.
    const r2 = await h.pool.query('SELECT name, version FROM records WHERE id = 2');
    expect(r2.rows[0]).toEqual({ name: 'name 2', version: 1 });

    const conflicts = await h.pool.query(
      'SELECT record_id, incoming, base_version, status FROM conflicts ORDER BY record_id',
    );
    expect(conflicts.rows).toEqual([
      {
        record_id: 2,
        incoming: { postId: 1, name: 'renamed', email: 'user2@example.com', body: 'body 2' },
        base_version: 1,
        status: 'pending',
      },
      expect.objectContaining({ record_id: 3, incoming: expect.objectContaining({ postId: 9 }) }),
      expect.objectContaining({ record_id: 4, incoming: expect.objectContaining({ body: 'new body' }) }),
    ]);

    expect(h.hub.of('conflict:detected')).toEqual([
      {
        event: 'conflict:detected',
        data: { uploadId: upload.id, filename: 'edits.csv', by: 'tab-b', count: 3 },
      },
    ]);
  });

  it('treats a case-only email change as a conflict', async () => {
    const upload = await uploadAndWait(h.app, csvOf(['1,1,name 1,USER1@example.com,body 1']));
    expect(upload).toMatchObject({ conflicted: 1 });
  });

  it('does not treat whitespace-only differences as a conflict', async () => {
    const upload = await uploadAndWait(h.app, csvOf(['1,1,  name 1  ,user1@example.com,body 1 ']));
    expect(upload).toMatchObject({ unchanged: 1, conflicted: 0 });
  });

  it('does not stack a second conflict for a change that is already pending', async () => {
    const edits = csvOf([row(2, 'renamed')]);
    await uploadAndWait(h.app, edits);
    const again = await uploadAndWait(h.app, edits, 'edits.csv', 'tab-b');
    expect(again).toMatchObject({ conflicted: 0, alreadyPending: 1 });
    expect(await count('conflicts')).toBe(1);
  });

  it('stages a different change to the same record as its own conflict', async () => {
    await uploadAndWait(h.app, csvOf([row(2, 'first edit')]));
    const second = await uploadAndWait(h.app, csvOf([row(2, 'second edit')]));
    expect(second).toMatchObject({ conflicted: 1 });
    expect(await count('conflicts', "record_id = 2 AND status = 'pending'")).toBe(2);
  });
});

describe('row-level validation', () => {
  it('imports valid rows, stores rejected ones and reports them', async () => {
    const res = await postCsv(
      h.app,
      csvOf([row(1), '1,abc,bad,x@example.com,b', row(2), '1,3,no email,,b', row(1, 'dup')]),
    );
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ total: 5, invalid: 3 });

    const upload = await waitForUpload(h.app, res.body.uploadId);
    expect(upload).toMatchObject({ status: 'completed', inserted: 2, invalid: 3 });
    expect(upload.errors).toMatchObject({
      invalidRows: 3,
      countsByCode: { not_integer: 1, required: 1, duplicate_id: 1 },
      truncated: false,
      header: ['postId', 'id', 'name', 'email', 'body'],
    });
    expect(upload.errors.details.map((d: { line: number }) => d.line)).toEqual([3, 5, 6]);
    expect(await count('upload_rejected_rows')).toBe(3);
  });

  it('serves errors.csv that can be fixed and re-uploaded', async () => {
    const { uploadId } = (
      await postCsv(h.app, csvOf([row(1), '1,2,"Smith, J",not-an-email,"quoted ""body"""']), 'my file.csv')
    ).body;
    await waitForUpload(h.app, uploadId);

    const res = await request(h.app).get(`/api/uploads/${uploadId}/errors.csv`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['content-disposition']).toBe('attachment; filename="my_file-errors.csv"');

    const parsed = await readCsv(res.text.replace('not-an-email', 'fixed@example.com'));
    expect(parsed.header.original).toEqual([...HEADER.split(','), 'line', 'error']);
    expect(parsed.warnings).toEqual(['Ignoring extra column(s): line, error']);
    expect(parsed.valid.map((v) => v.record)).toEqual([
      { postId: 1, id: 2, name: 'Smith, J', email: 'fixed@example.com', body: 'quoted "body"' },
    ]);
  });

  it('serves a header-only errors.csv when nothing was rejected', async () => {
    const upload = await uploadAndWait(h.app, csvOf([row(1)]));
    const res = await request(h.app).get(`/api/uploads/${upload.id}/errors.csv`);
    expect(res.text).toBe(`${HEADER},line,error\r\n`);
  });

  it('warns when most rows are invalid', async () => {
    const res = await postCsv(h.app, csvOf([row(1), 'x', 'y']));
    expect(res.body.warnings).toEqual(['2 of 3 rows are invalid. This may be the wrong file.']);
    await waitForUpload(h.app, res.body.uploadId);
  });
});

describe('file-level rejection stores nothing', () => {
  async function expectRejected(res: request.Response, status: number, error: string) {
    expect(res.status).toBe(status);
    expect(res.body.error).toBe(error);
    expect(await count('uploads')).toBe(0);
    expect(await count('records')).toBe(0);
    expect(h.hub.sent).toEqual([]);
  }

  it('rejects a request with no file', async () => {
    await expectRejected(await request(h.app).post('/api/uploads'), 400, 'no_file');
  });

  it('rejects a file without a .csv extension', async () => {
    await expectRejected(await postCsv(h.app, csvOf([row(1)]), 'data.txt'), 415, 'not_csv');
  });

  it('accepts an upper-case .CSV extension', async () => {
    const res = await postCsv(h.app, csvOf([row(1)]), 'DATA.CSV');
    expect(res.status).toBe(202);
    // Let the background import finish so it can't leak into the next test.
    await waitForUpload(h.app, res.body.uploadId);
  });

  it('rejects a file over 10 MB', async () => {
    const big = Buffer.alloc(10 * 1024 * 1024 + 1, 'a');
    await expectRejected(await postCsv(h.app, big), 413, 'file_too_large');
  });

  it('rejects an empty file', async () => {
    await expectRejected(await postCsv(h.app, Buffer.alloc(0)), 400, 'empty_file');
  });

  it('rejects a header-only file', async () => {
    await expectRejected(await postCsv(h.app, csvOf([])), 400, 'no_data_rows');
  });

  it('rejects a missing column and names it', async () => {
    const res = await postCsv(h.app, csvOf(['1,1,n,b'], 'postId,id,name,body'));
    await expectRejected(res, 400, 'missing_columns');
    expect(res.body.message).toContain('email');
    expect(res.body.line).toBe(1);
  });

  it('rejects malformed quoting with the line number', async () => {
    const res = await postCsv(h.app, csvOf([row(1), '1,2,"bad"quote,a@x.io,b']));
    await expectRejected(res, 400, 'malformed_csv');
    expect(res.body.line).toBe(3);
  });

  it('rejects a second file field', async () => {
    const res = await request(h.app)
      .post('/api/uploads')
      .attach('file', csvOf([row(1)]), 'a.csv')
      .attach('file', csvOf([row(2)]), 'b.csv');
    await expectRejected(res, 400, 'bad_upload');
  });
});

describe('GET /api/uploads/:id', () => {
  it.each(['not-a-uuid', '00000000-0000-0000-0000-000000000000'])('404s for %s', async (id) => {
    expect((await request(h.app).get(`/api/uploads/${id}`)).status).toBe(404);
    expect((await request(h.app).get(`/api/uploads/${id}/errors.csv`)).status).toBe(404);
  });

  it('labels uploads with an invalid client id as anonymous', async () => {
    const upload = await uploadAndWait(h.app, csvOf([row(1)]), 'a.csv', 'bad id with spaces');
    expect(upload.clientId).toBe('anonymous');
  });
});

describe('progress reporting', () => {
  const small = createHarness(50);
  afterAll(() => small.pool.end());

  it('emits one progress event per batch, ending at the total', async () => {
    const rows = Array.from({ length: 120 }, (_, i) => row(i + 1));
    const { uploadId } = (await postCsv(small.app, csvOf([...rows, 'bad']))).body;
    await waitForUpload(small.app, uploadId);
    const progress = small.hub.of('upload:progress', uploadId).map((e) => e.data.processed);
    // Invalid rows count as processed up front: 50+1, 100+1, 120+1.
    expect(progress).toEqual([51, 101, 121]);
    expect(small.hub.of('upload:progress', uploadId).at(-1)!.data.total).toBe(121);
  });
});

describe('GET /api/events', () => {
  it('streams SSE with the right headers and delivers broadcasts', async () => {
    const server = h.app.listen(0);
    const { port } = server.address() as AddressInfo;
    const controller = new AbortController();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/events?clientId=tab-z`, {
        signal: controller.signal,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('text/event-stream');
      expect(res.headers.get('x-accel-buffering')).toBe('no');

      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let text = '';
      const readUntil = async (needle: string) => {
        while (!text.includes(needle)) {
          const { value, done } = await reader.read();
          if (done) throw new Error('stream ended');
          text += decoder.decode(value, { stream: true });
        }
      };

      await readUntil('event: hello');
      expect(text).toContain('"clientId":"tab-z"');
      h.hub.broadcast('records:changed', { source: 'test' });
      await readUntil('event: records:changed');
      expect(text).toContain('data: {"source":"test"}');
    } finally {
      controller.abort();
      server.closeAllConnections();
      server.close();
    }
  });
});
