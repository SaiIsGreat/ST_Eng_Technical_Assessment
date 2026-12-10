import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, csvOf, resetDb, uploadAndWait } from './harness.js';

const SAMPLE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../data.csv');

const h = createHarness();
afterAll(() => h.pool.end());

const list = (query: Record<string, string | number> = {}) =>
  request(h.app).get('/api/records').query(query);

const ids = (res: request.Response) => res.body.items.map((r: { id: number }) => r.id);

describe('GET /api/records on the sample data', () => {
  beforeAll(async () => {
    await resetDb(h.pool);
    await uploadAndWait(h.app, await readFile(SAMPLE));
  });

  it('returns the first page with defaults', async () => {
    const res = await list();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ total: 500, page: 1, pageSize: 20, totalPages: 25 });
    expect(ids(res)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(res.body.items[0]).toEqual({
      id: 1,
      postId: 1,
      name: 'id labore ex et quam laborum',
      email: 'Eliseo@gardner.biz',
      body: expect.stringContaining('\\ntempora'),
      version: 1,
      updatedAt: expect.any(String),
      updatedBy: 'tab-a',
      hasPendingConflict: false,
    });
  });

  it('pages through in id order with no gaps or repeats', async () => {
    const seen: number[] = [];
    for (let page = 1; page <= 5; page++) seen.push(...ids(await list({ page, pageSize: 100 })));
    expect(seen).toEqual(Array.from({ length: 500 }, (_, i) => i + 1));
  });

  it('returns the last partial page', async () => {
    const res = await list({ page: 17, pageSize: 30 });
    expect(ids(res)).toEqual(Array.from({ length: 20 }, (_, i) => 481 + i));
    expect(res.body.totalPages).toBe(17);
  });

  it('returns an empty page past the end, with the real total', async () => {
    const res = await list({ page: 26 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ items: [], total: 500, totalPages: 25 });
  });

  it('finds a name substring', async () => {
    const res = await list({ q: 'labore ex et quam' });
    expect(ids(res)).toEqual([1]);
    expect(res.body.total).toBe(1);
  });

  it('finds part of an email, ignoring case', async () => {
    expect(ids(await list({ q: 'ELISEO@GARD' }))).toEqual([1]);
  });

  it('finds text in the body', async () => {
    const res = await list({ q: 'tempora quo necessitatibus' });
    expect(ids(res)).toContain(1);
  });

  it('matches a numeric search against id and postId exactly, as well as text', async () => {
    const res = await list({ q: '7', pageSize: 100 });
    const found: { id: number; postId: number }[] = res.body.items;
    // id 7, the five comments on post 7 (ids 31-35), and any text containing "7".
    expect(found.some((r) => r.id === 7)).toBe(true);
    expect(found.filter((r) => r.postId === 7).map((r) => r.id)).toEqual([31, 32, 33, 34, 35]);
  });

  it('counts the total across all matching pages', async () => {
    const all = await list({ q: '.biz', pageSize: 100 });
    const page2 = await list({ q: '.biz', pageSize: 5, page: 2 });
    expect(page2.body.total).toBe(all.body.total);
    expect(ids(page2)).toEqual(ids(all).slice(5, 10));
  });

  it('returns no items for a search with no matches', async () => {
    const res = await list({ q: 'zzzz-no-such-text' });
    expect(res.body).toMatchObject({ items: [], total: 0, totalPages: 0 });
  });

  it.each([
    [{ page: 0 }, 'page'],
    [{ pageSize: 101 }, 'pageSize'],
    [{ q: 'a'.repeat(201) }, 'q'],
  ])('rejects %j with 400', async (query, field) => {
    const res = await list(query);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'bad_query', message: expect.stringContaining(field) });
  });
});

describe('search treats special characters literally', () => {
  beforeEach(async () => {
    await resetDb(h.pool);
    await uploadAndWait(
      h.app,
      csvOf([
        '1,1,discount 50% off,a@x.io,b',
        '1,2,discount 500 off,b@x.io,b',
        '1,3,snake_case,c@x.io,b',
        '1,4,snakeXcase,d@x.io,b',
        '1,5,back\\slash,e@x.io,b',
        "1,6,O'Brien,f@x.io,b",
        '1,7,Zoë café,g@x.io,b',
      ]),
    );
  });

  it.each([
    ['50%', [1]],
    ['e_c', [3]],
    ['k\\s', [5]],
    ["O'Bri", [6]],
    ['ZOË', [7]],
    ['café', [7]],
    ["'; DROP TABLE records; --", []],
  ])('q=%j matches %j', async (q, expected) => {
    expect(ids(await list({ q }))).toEqual(expected);
  });

  it('still has every record after the injection-style search', async () => {
    await list({ q: "'; DROP TABLE records; --" });
    expect((await list()).body.total).toBe(7);
  });
});

describe('pending conflict flag', () => {
  it('marks records with a pending conflict', async () => {
    await resetDb(h.pool);
    await uploadAndWait(h.app, csvOf(['1,1,original,a@x.io,b', '1,2,other,b@x.io,b']));
    await uploadAndWait(h.app, csvOf(['1,1,changed,a@x.io,b']));
    const flags = (await list()).body.items.map(
      (r: { id: number; hasPendingConflict: boolean }) => [r.id, r.hasPendingConflict],
    );
    expect(flags).toEqual([
      [1, true],
      [2, false],
    ]);
  });
});
