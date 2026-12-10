import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, csvOf, resetDb, row, uploadAndWait } from './harness.js';

const h = createHarness();
afterAll(() => h.pool.end());

interface View {
  id: number;
  recordId: number;
  uploadId: string;
  status: string;
  current: Record<string, unknown>;
  currentVersion: number;
  incoming: Record<string, unknown>;
  baseVersion: number;
  changedFields: string[];
  resolvedBy: string | null;
}

const listConflicts = (query: Record<string, string | number> = {}) =>
  request(h.app).get('/api/conflicts').query(query);

const resolve = (id: number, body: object, clientId = 'tab-a') =>
  request(h.app).post(`/api/conflicts/${id}/resolve`).set('X-Client-Id', clientId).send(body);

async function pending(): Promise<View[]> {
  return (await listConflicts({ pageSize: 100 })).body.items;
}

async function recordRow(id: number) {
  const { rows } = await h.pool.query(
    'SELECT name, body, version, updated_by FROM records WHERE id = $1',
    [id],
  );
  return rows[0];
}

/** Simulates another session editing a record (inline edit lands later). */
async function editRecord(id: number, name: string) {
  await h.pool.query(
    `UPDATE records SET name = $2, version = version + 1, updated_by = 'tab-x' WHERE id = $1`,
    [id, name],
  );
}

let base: { id: string };
let edits: { id: string };

beforeEach(async () => {
  await resetDb(h.pool);
  base = await uploadAndWait(h.app, csvOf([row(1), row(2), row(3)]), 'base.csv', 'tab-a');
  edits = await uploadAndWait(
    h.app,
    csvOf([row(1, 'renamed 1'), row(2, 'name 2', 1, 'new body 2'), row(3)]),
    'edits.csv',
    'tab-b',
  );
  h.hub.sent.length = 0;
});

describe('GET /api/conflicts', () => {
  it('lists pending conflicts with both versions and the changed fields', async () => {
    const res = await listConflicts();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ total: 2, page: 1, pageSize: 20, totalPages: 1 });
    expect(res.body.items[0]).toEqual({
      id: expect.any(Number),
      recordId: 1,
      uploadId: edits.id,
      filename: 'edits.csv',
      uploadedBy: 'tab-b',
      status: 'pending',
      current: { postId: 1, name: 'name 1', email: 'user1@example.com', body: 'body 1' },
      currentVersion: 1,
      incoming: { postId: 1, name: 'renamed 1', email: 'user1@example.com', body: 'body 1' },
      baseVersion: 1,
      changedFields: ['name'],
      resolvedBy: null,
      resolvedAt: null,
      createdAt: expect.any(String),
    });
    expect(res.body.items[1]).toMatchObject({ recordId: 2, changedFields: ['body'] });
  });

  it('pages and filters by upload', async () => {
    expect((await listConflicts({ pageSize: 1, page: 2 })).body.items[0].recordId).toBe(2);
    expect((await listConflicts({ uploadId: base.id })).body.total).toBe(0);
    expect((await listConflicts({ uploadId: edits.id })).body.total).toBe(2);
  });

  it.each<Record<string, string | number>>([{ uploadId: 'nope' }, { page: 0 }, { pageSize: 1000 }])(
    'rejects %j',
    async (q) => {
      expect((await listConflicts(q)).status).toBe(400);
    },
  );
});

describe('POST /api/conflicts/:id/resolve', () => {
  it('takes the incoming values: record updated, version bumped, tabs told', async () => {
    const [c] = await pending();
    const res = await resolve(c!.id, { choice: 'incoming', expectedVersion: 1 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      result: 'resolved',
      conflict: { status: 'took_incoming', resolvedBy: 'tab-a', currentVersion: 2 },
    });
    expect(await recordRow(1)).toEqual({
      name: 'renamed 1',
      body: 'body 1',
      version: 2,
      updated_by: 'tab-a',
    });
    expect(h.hub.sent.map((e) => e.event)).toEqual(['conflict:resolved', 'records:changed']);
    expect(h.hub.sent[0]!.data).toEqual({
      id: c!.id,
      recordId: 1,
      uploadId: edits.id,
      status: 'took_incoming',
      by: 'tab-a',
    });
    expect(h.hub.sent[1]!.data).toEqual({ source: 'resolve', ids: [1], by: 'tab-a' });
    expect((await pending()).map((p) => p.recordId)).toEqual([2]);
  });

  it('keeps the current values: record untouched, no records:changed', async () => {
    const [c] = await pending();
    const res = await resolve(c!.id, { choice: 'current' });
    expect(res.status).toBe(200);
    expect(res.body.conflict.status).toBe('kept_current');
    expect(await recordRow(1)).toMatchObject({ name: 'name 1', version: 1 });
    expect(h.hub.sent.map((e) => e.event)).toEqual(['conflict:resolved']);
  });

  it("counts down the upload's pendingConflicts while keeping conflicted as found", async () => {
    const detail = async () => (await request(h.app).get(`/api/uploads/${edits.id}`)).body;
    expect(await detail()).toMatchObject({ conflicted: 2, pendingConflicts: 2 });

    const [c] = await pending();
    await resolve(c!.id, { choice: 'current' });
    expect(await detail()).toMatchObject({ conflicted: 2, pendingConflicts: 1 });

    await request(h.app).post(`/api/uploads/${edits.id}/resolve-all`).send({ choice: 'incoming' });
    expect(await detail()).toMatchObject({ conflicted: 2, pendingConflicts: 0 });
    // The base upload never had conflicts.
    expect((await request(h.app).get(`/api/uploads/${base.id}`)).body.pendingConflicts).toBe(0);
  });

  it('clears the pending flag on the records list', async () => {
    const [c] = await pending();
    await resolve(c!.id, { choice: 'current' });
    const rec = (await request(h.app).get('/api/records')).body.items[0];
    expect(rec).toMatchObject({ id: 1, hasPendingConflict: false });
  });

  it('answers 409 already_resolved, naming who resolved it', async () => {
    const [c] = await pending();
    await resolve(c!.id, { choice: 'current' }, 'tab-b');
    h.hub.sent.length = 0;
    const res = await resolve(c!.id, { choice: 'incoming', expectedVersion: 1 }, 'tab-a');
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      error: 'already_resolved',
      message: 'Already resolved by tab-b',
      conflict: { status: 'kept_current', resolvedBy: 'tab-b' },
    });
    expect(await recordRow(1)).toMatchObject({ name: 'name 1', version: 1 });
    expect(h.hub.sent).toEqual([]);
  });

  it('answers 409 stale when the record changed since the diff was shown', async () => {
    const [c] = await pending();
    await editRecord(1, 'edited by someone else');

    const res = await resolve(c!.id, { choice: 'incoming', expectedVersion: 1 });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      error: 'stale',
      conflict: {
        status: 'pending',
        current: { name: 'edited by someone else' },
        currentVersion: 2,
        changedFields: ['name'],
      },
    });
    // The other session's edit is not overwritten.
    expect(await recordRow(1)).toMatchObject({ name: 'edited by someone else', version: 2 });

    // Deciding again against the fresh diff works.
    const retry = await resolve(c!.id, { choice: 'incoming', expectedVersion: 2 });
    expect(retry.status).toBe(200);
    expect(await recordRow(1)).toMatchObject({ name: 'renamed 1', version: 3 });
  });

  it('closes as superseded when the record already equals the incoming values', async () => {
    const [c] = await pending();
    await editRecord(1, 'renamed 1');
    const res = await resolve(c!.id, { choice: 'incoming', expectedVersion: 1 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ result: 'superseded', conflict: { status: 'superseded' } });
    expect(await recordRow(1)).toMatchObject({ version: 2 });
  });

  it('lets "keep current" through even when the record changed meanwhile', async () => {
    const [c] = await pending();
    await editRecord(1, 'edited by someone else');
    const res = await resolve(c!.id, { choice: 'current' });
    expect(res.status).toBe(200);
    expect(await recordRow(1)).toMatchObject({ name: 'edited by someone else' });
  });

  it.each([
    [{}, 'bad_choice'],
    [{ choice: 'theirs' }, 'bad_choice'],
    [{ choice: 'incoming' }, 'bad_version'],
    [{ choice: 'incoming', expectedVersion: '1' }, 'bad_version'],
    [{ choice: 'incoming', expectedVersion: 0 }, 'bad_version'],
    [{ choice: 'incoming', expectedVersion: 1.5 }, 'bad_version'],
  ])('rejects body %j with 400 %s', async (body, error) => {
    const [c] = await pending();
    const res = await resolve(c!.id, body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(error);
  });

  it('rejects malformed JSON with 400', async () => {
    const [c] = await pending();
    const res = await request(h.app)
      .post(`/api/conflicts/${c!.id}/resolve`)
      .set('Content-Type', 'application/json')
      .send('{"choice":');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('bad_json');
  });

  it.each(['999999', 'abc', '-1'])('404s for conflict id %s', async (id) => {
    const res = await request(h.app).post(`/api/conflicts/${id}/resolve`).send({ choice: 'current' });
    expect(res.status).toBe(404);
  });
});

describe('several conflicts on one record', () => {
  let a: View;
  let b: View;
  beforeEach(async () => {
    await uploadAndWait(h.app, csvOf([row(1, 'second edit')]), 'more.csv', 'tab-c');
    h.hub.sent.length = 0;
    [a, b] = (await pending()).filter((c) => c.recordId === 1) as [View, View];
  });

  it('refreshes the other conflict after one is taken, and blocks its stale click', async () => {
    await resolve(a.id, { choice: 'incoming', expectedVersion: 1 });

    const updated = h.hub.of('conflict:updated');
    expect(updated).toHaveLength(1);
    expect(updated[0]!.data).toMatchObject({
      id: b.id,
      status: 'pending',
      current: { name: 'renamed 1' },
      currentVersion: 2,
      incoming: { name: 'second edit' },
    });

    // b's user clicked on the old diff (version 1): refused, not overwritten.
    const stale = await resolve(b.id, { choice: 'incoming', expectedVersion: 1 }, 'tab-c');
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe('stale');
    expect(await recordRow(1)).toMatchObject({ name: 'renamed 1', version: 2 });

    // With the fresh diff (version 2) it goes through.
    const ok = await resolve(b.id, { choice: 'incoming', expectedVersion: 2 }, 'tab-c');
    expect(ok.status).toBe(200);
    expect(await recordRow(1)).toMatchObject({ name: 'second edit', version: 3 });
  });

  it('supersedes another conflict whose incoming values now match', async () => {
    // A duplicate of a's change from a different upload (uploads dedupe this,
    // but an inline edit or older data can produce it).
    const { rows } = await h.pool.query(
      `INSERT INTO conflicts (record_id, upload_id, incoming, base_version)
       SELECT record_id, $2, incoming, base_version FROM conflicts WHERE id = $1
       RETURNING id`,
      [a.id, base.id],
    );
    const dupId = rows[0].id;
    await resolve(a.id, { choice: 'incoming', expectedVersion: 1 });

    const closed = h.hub.of('conflict:resolved').map((e) => e.data);
    expect(closed).toContainEqual({
      id: dupId,
      recordId: 1,
      uploadId: base.id,
      status: 'superseded',
      by: 'tab-a',
    });
    const status = await h.pool.query('SELECT status FROM conflicts WHERE id = $1', [dupId]);
    expect(status.rows[0].status).toBe('superseded');
  });
});

describe('races', () => {
  it('two tabs resolving the same conflict at once: exactly one wins', async () => {
    const [c] = await pending();
    const results = await Promise.all([
      resolve(c!.id, { choice: 'incoming', expectedVersion: 1 }, 'tab-a'),
      resolve(c!.id, { choice: 'current' }, 'tab-b'),
    ]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409]);
    const loser = results.find((r) => r.status === 409)!;
    expect(loser.body.error).toBe('already_resolved');

    // The record matches whoever won.
    const winner = results.find((r) => r.status === 200)!.body.conflict.status;
    expect((await recordRow(1)).name).toBe(winner === 'took_incoming' ? 'renamed 1' : 'name 1');
    expect(h.hub.of('conflict:resolved')).toHaveLength(1);
  });

  it('two conflicts on one record taken at once from the same diff: one applies, one is stale', async () => {
    await uploadAndWait(h.app, csvOf([row(1, 'second edit')]), 'more.csv', 'tab-c');
    const [a, b] = (await pending()).filter((c) => c.recordId === 1);
    const results = await Promise.all([
      resolve(a!.id, { choice: 'incoming', expectedVersion: 1 }, 'tab-a'),
      resolve(b!.id, { choice: 'incoming', expectedVersion: 1 }, 'tab-c'),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.status === 409)!.body.error).toBe('stale');
    expect((await recordRow(1)).version).toBe(2);
  });

  it('many simultaneous clicks on one conflict: one success, the rest 409', async () => {
    const [c] = await pending();
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        resolve(c!.id, { choice: 'incoming', expectedVersion: 1 }, `tab-${i}`),
      ),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(7);
    expect((await recordRow(1)).version).toBe(2);
  });
});

describe('POST /api/uploads/:id/resolve-all', () => {
  const resolveAll = (uploadId: string, body: object, clientId = 'tab-a') =>
    request(h.app).post(`/api/uploads/${uploadId}/resolve-all`).set('X-Client-Id', clientId).send(body);

  it('takes every incoming value from one upload', async () => {
    const res = await resolveAll(edits.id, { choice: 'incoming' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ resolved: 2, superseded: 0, stale: 0, alreadyResolved: 0 });
    expect(await recordRow(1)).toMatchObject({ name: 'renamed 1', version: 2 });
    expect(await recordRow(2)).toMatchObject({ body: 'new body 2', version: 2 });
    expect(await pending()).toEqual([]);
    expect(h.hub.sent.map((e) => e.event)).toEqual(['conflict:bulk-resolved', 'records:changed']);
    expect(h.hub.sent[0]!.data).toMatchObject({ uploadId: edits.id, choice: 'incoming', resolved: 2 });
  });

  it('keeps every current value', async () => {
    const res = await resolveAll(edits.id, { choice: 'current' });
    expect(res.body).toMatchObject({ resolved: 2 });
    expect(await recordRow(1)).toMatchObject({ name: 'name 1', version: 1 });
    expect(h.hub.sent.map((e) => e.event)).toEqual(['conflict:bulk-resolved']);
  });

  it('skips records that changed after detection, leaving them for review', async () => {
    await editRecord(2, 'edited by someone else');
    const res = await resolveAll(edits.id, { choice: 'incoming' });
    expect(res.body).toEqual({ resolved: 1, superseded: 0, stale: 1, alreadyResolved: 0 });
    expect(await recordRow(2)).toMatchObject({ name: 'edited by someone else' });
    expect((await pending()).map((p) => p.recordId)).toEqual([2]);
  });

  it('only touches the given upload', async () => {
    await uploadAndWait(h.app, csvOf([row(3, 'other upload')]), 'other.csv');
    await resolveAll(edits.id, { choice: 'current' });
    expect((await pending()).map((p) => p.recordId)).toEqual([3]);
  });

  it('does nothing and sends nothing for an upload with no pending conflicts', async () => {
    const res = await resolveAll(base.id, { choice: 'incoming' });
    expect(res.body).toEqual({ resolved: 0, superseded: 0, stale: 0, alreadyResolved: 0 });
    expect(h.hub.sent).toEqual([]);
  });

  it('rejects a bad choice and an unknown upload id format', async () => {
    expect((await resolveAll(edits.id, { choice: 'x' })).status).toBe(400);
    expect((await resolveAll('nope', { choice: 'current' })).status).toBe(404);
  });
});
