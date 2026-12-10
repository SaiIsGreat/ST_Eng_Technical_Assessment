import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, csvOf, resetDb, row, uploadAndWait } from './harness.js';

const h = createHarness();
afterAll(() => h.pool.end());

const fields = (id: number, overrides: Record<string, unknown> = {}) => ({
  postId: 1,
  name: `name ${id}`,
  email: `user${id}@example.com`,
  body: `body ${id}`,
  ...overrides,
});

const patch = (id: number | string, body: object, clientId = 'tab-a') =>
  request(h.app).patch(`/api/records/${id}`).set('X-Client-Id', clientId).send(body);

async function recordRow(id: number) {
  const { rows } = await h.pool.query(
    'SELECT name, email, body, version, updated_by FROM records WHERE id = $1',
    [id],
  );
  return rows[0];
}

beforeEach(async () => {
  await resetDb(h.pool);
  await uploadAndWait(h.app, csvOf([row(1), row(2)]));
  h.hub.sent.length = 0;
});

describe('GET /api/records/:id', () => {
  it('returns one record', async () => {
    const res = await request(h.app).get('/api/records/1');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 1, name: 'name 1', version: 1, hasPendingConflict: false });
  });

  it.each(['999', 'abc', '-1'])('404s for %s', async (id) => {
    expect((await request(h.app).get(`/api/records/${id}`)).status).toBe(404);
  });
});

describe('PATCH /api/records/:id', () => {
  it('saves an edit, bumps the version and tells every tab', async () => {
    const res = await patch(1, { ...fields(1, { name: 'edited' }), version: 1 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      result: 'saved',
      record: { id: 1, name: 'edited', version: 2, updatedBy: 'tab-a' },
    });
    expect(await recordRow(1)).toMatchObject({ name: 'edited', version: 2, updated_by: 'tab-a' });
    expect(h.hub.sent).toEqual([
      { event: 'records:changed', data: { source: 'edit', ids: [1], by: 'tab-a' } },
    ]);
  });

  it('trims fields like uploads do', async () => {
    const res = await patch(1, { ...fields(1, { name: '  spaced  ' }), version: 1 });
    expect(res.body.record.name).toBe('spaced');
  });

  it('accepts a matching id in the body', async () => {
    const res = await patch(1, { id: 1, ...fields(1, { name: 'x' }), version: 1 });
    expect(res.status).toBe(200);
  });

  it('treats a case-only email change as a change', async () => {
    const res = await patch(1, { ...fields(1, { email: 'USER1@example.com' }), version: 1 });
    expect(res.body.result).toBe('saved');
  });

  it('does nothing for a save with no changes: no version bump, no broadcast', async () => {
    const res = await patch(1, { ...fields(1), version: 1 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ result: 'unchanged', record: { version: 1 } });
    expect(h.hub.sent).toEqual([]);
  });

  it('answers 409 stale with the current record when someone else saved first', async () => {
    await patch(1, { ...fields(1, { name: 'first' }), version: 1 }, 'tab-b');
    h.hub.sent.length = 0;

    const res = await patch(1, { ...fields(1, { name: 'second' }), version: 1 }, 'tab-a');
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      error: 'stale',
      current: { name: 'first', version: 2, updatedBy: 'tab-b' },
    });
    expect(await recordRow(1)).toMatchObject({ name: 'first', version: 2 });
    expect(h.hub.sent).toEqual([]);

    // "Overwrite with mine": resend against the version they now see.
    const retry = await patch(1, { ...fields(1, { name: 'second' }), version: 2 }, 'tab-a');
    expect(retry.status).toBe(200);
    expect(await recordRow(1)).toMatchObject({ name: 'second', version: 3 });
  });

  it('accepts a stale save whose values already match (nothing to overwrite)', async () => {
    await patch(1, { ...fields(1, { name: 'same' }), version: 1 }, 'tab-b');
    const res = await patch(1, { ...fields(1, { name: 'same' }), version: 1 }, 'tab-a');
    expect(res.status).toBe(200);
    expect(res.body.result).toBe('unchanged');
  });

  it('two tabs saving the same version at once: one saves, one is stale', async () => {
    const results = await Promise.all([
      patch(1, { ...fields(1, { name: 'A' }), version: 1 }, 'tab-a'),
      patch(1, { ...fields(1, { name: 'B' }), version: 1 }, 'tab-b'),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = results.find((r) => r.status === 200)!.body.record.name;
    expect(await recordRow(1)).toMatchObject({ name: winner, version: 2 });
  });

  it('reports every invalid field with the upload validator messages', async () => {
    const res = await patch(1, { postId: 0, name: '', email: 'bad', body: 'x', version: 1 });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_fields');
    expect(res.body.errors.map((e: { field: string; code: string }) => `${e.field}:${e.code}`)).toEqual([
      'postId:out_of_range',
      'name:required',
      'email:invalid_email',
    ]);
    expect(await recordRow(1)).toMatchObject({ version: 1 });
  });

  it.each([
    [{}, 'bad_version'],
    [{ version: '1' }, 'bad_version'],
    [{ version: 0 }, 'bad_version'],
    [{ id: 2, version: 1 }, 'id_immutable'],
  ])('rejects %j with 400 %s', async (extra, error) => {
    const res = await patch(1, { ...fields(1, { name: 'x' }), ...extra });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(error);
  });

  it.each(['999', 'abc'])('404s for record %s', async (id) => {
    expect((await patch(id, { ...fields(1), version: 1 })).status).toBe(404);
  });
});

describe('inline edits and pending upload conflicts', () => {
  let conflictId: number;
  beforeEach(async () => {
    await uploadAndWait(h.app, csvOf([row(1, 'from upload')]), 'edits.csv', 'tab-b');
    conflictId = (await request(h.app).get('/api/conflicts')).body.items[0].id;
    h.hub.sent.length = 0;
  });

  it('refreshes the conflict diff after an edit, and refuses a click on the old diff', async () => {
    await patch(1, { ...fields(1, { name: 'hand edited' }), version: 1 });

    const updated = h.hub.of('conflict:updated');
    expect(updated).toHaveLength(1);
    expect(updated[0]!.data).toMatchObject({
      id: conflictId,
      status: 'pending',
      current: { name: 'hand edited' },
      currentVersion: 2,
      incoming: { name: 'from upload' },
    });

    const stale = await request(h.app)
      .post(`/api/conflicts/${conflictId}/resolve`)
      .send({ choice: 'incoming', expectedVersion: 1 });
    expect(stale.status).toBe(409);
    expect(await recordRow(1)).toMatchObject({ name: 'hand edited' });
  });

  it('closes the conflict as superseded when the edit matches the upload', async () => {
    await patch(1, { ...fields(1, { name: 'from upload' }), version: 1 });
    expect(h.hub.of('conflict:resolved').map((e) => e.data)).toEqual([
      {
        id: conflictId,
        recordId: 1,
        uploadId: expect.any(String),
        status: 'superseded',
        by: 'tab-a',
      },
    ]);
    expect((await request(h.app).get('/api/conflicts')).body.total).toBe(0);
    expect((await request(h.app).get('/api/records/1')).body.hasPendingConflict).toBe(false);
  });

  it('an edit racing a resolve on the same record: exactly one applies', async () => {
    const [edit, resolve] = await Promise.all([
      patch(1, { ...fields(1, { name: 'hand edited' }), version: 1 }),
      request(h.app)
        .post(`/api/conflicts/${conflictId}/resolve`)
        .send({ choice: 'incoming', expectedVersion: 1 }),
    ]);
    expect([edit.status, resolve.status].sort()).toEqual([200, 409]);
    expect((await recordRow(1)).version).toBe(2);
  });
});
