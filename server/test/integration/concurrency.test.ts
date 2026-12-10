import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, csvOf, postCsv, resetDb, row, uploadAndWait, waitForUpload } from './harness.js';

// Small batches so two uploads interleave across many transactions.
const h = createHarness(25);
afterAll(() => h.pool.end());
beforeEach(() => resetDb(h.pool));

const ids = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

async function uploadBoth(a: Buffer, b: Buffer) {
  const [ra, rb] = await Promise.all([
    postCsv(h.app, a, 'a.csv', 'tab-a'),
    postCsv(h.app, b, 'b.csv', 'tab-b'),
  ]);
  expect([ra.status, rb.status]).toEqual([202, 202]);
  return Promise.all([waitForUpload(h.app, ra.body.uploadId), waitForUpload(h.app, rb.body.uploadId)]);
}

describe('two simultaneous uploads', () => {
  it('of different values for the same new ids: one wins each id, the other conflicts', async () => {
    const n = 300;
    const [a, b] = await uploadBoth(
      csvOf(ids(n).map((id) => row(id, `A ${id}`))),
      // Reverse order in the second file: batches are sorted, so no deadlock.
      csvOf(ids(n).reverse().map((id) => row(id, `B ${id}`))),
    );

    expect(a.status).toBe('completed');
    expect(b.status).toBe('completed');
    expect(a.inserted + b.inserted).toBe(n);
    expect(a.conflicted + b.conflicted).toBe(n);
    expect(a.unchanged + b.unchanged).toBe(0);

    const records = await h.pool.query('SELECT count(*)::int AS n FROM records');
    expect(records.rows[0].n).toBe(n);

    // Exactly one pending conflict per id, and it holds the losing upload's value.
    const perId = await h.pool.query(`
      SELECT r.id, r.name AS current, c.incoming->>'name' AS incoming
      FROM records r JOIN conflicts c ON c.record_id = r.id
      WHERE c.status = 'pending' ORDER BY r.id`);
    expect(perId.rows).toHaveLength(n);
    for (const r of perId.rows) {
      expect(new Set([r.current, r.incoming])).toEqual(new Set([`A ${r.id}`, `B ${r.id}`]));
    }
  });

  it('of identical new rows: every row is inserted once, the rest count as unchanged', async () => {
    const file = csvOf(ids(200).map((id) => row(id)));
    const [a, b] = await uploadBoth(file, file);
    expect(a.inserted + b.inserted).toBe(200);
    expect(a.unchanged + b.unchanged).toBe(200);
    expect(a.conflicted + b.conflicted).toBe(0);
  });

  it('of different edits to the same existing rows: both are staged against the same version', async () => {
    await uploadAndWait(h.app, csvOf(ids(100).map((id) => row(id))));
    const [a, b] = await uploadBoth(
      csvOf(ids(100).map((id) => row(id, `A ${id}`))),
      csvOf(ids(100).map((id) => row(id, `B ${id}`))),
    );
    expect(a.conflicted).toBe(100);
    expect(b.conflicted).toBe(100);

    const pending = await h.pool.query(`
      SELECT record_id, count(*)::int AS n, min(base_version) AS v
      FROM conflicts WHERE status = 'pending' GROUP BY record_id`);
    expect(pending.rows).toHaveLength(100);
    expect(pending.rows.every((r) => r.n === 2 && r.v === 1)).toBe(true);

    // Records themselves are untouched.
    const changed = await h.pool.query(`SELECT count(*)::int AS n FROM records WHERE version <> 1`);
    expect(changed.rows[0].n).toBe(0);
  });

  it('of the same edit to existing rows: staged once, the other sees it already pending', async () => {
    await uploadAndWait(h.app, csvOf(ids(50).map((id) => row(id))));
    const edit = csvOf(ids(50).map((id) => row(id, `edited ${id}`)));
    const [a, b] = await uploadBoth(edit, edit);
    expect(a.conflicted + b.conflicted).toBe(50);
    expect(a.alreadyPending + b.alreadyPending).toBe(50);
  });
});
