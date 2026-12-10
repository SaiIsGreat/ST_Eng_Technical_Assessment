import { Router } from 'express';
import type { Pool } from '../db/pool.js';
import { asExactId, escapeLike, parseListQuery } from '../services/recordQuery.js';
import { RECORD_VIEW_SQL, type RecordService } from '../services/recordService.js';
import { validateRecord } from '../services/validator.js';
import { clientIdFrom } from './clientId.js';

// Must match the records_search_trgm index expression exactly for the index
// to be used (migrations/001_init.sql).
const SEARCH_EXPR = `(r.name || ' ' || r.email || ' ' || r.body)`;
const ID_RE = /^\d{1,10}$/;

export function recordsRouter(pool: Pool, records: RecordService): Router {
  const router = Router();

  /**
   * GET /api/records?page=1&pageSize=20&q=text
   * Paging and search run in the database, so the browser only ever holds
   * one page. Search is a case-insensitive substring match over name, email
   * and body, backed by a trigram index. A numeric q also matches id and
   * postId exactly.
   */
  router.get('/', async (req, res) => {
    const parsed = parseListQuery(req.query);
    if (!parsed.ok) {
      res.status(400).json({ error: 'bad_query', message: parsed.message });
      return;
    }
    const { page, pageSize, q } = parsed.value;

    const params: unknown[] = [];
    let where = 'TRUE';
    if (q) {
      params.push(`%${escapeLike(q)}%`);
      where = `${SEARCH_EXPR} ILIKE $1 ESCAPE '\\'`;
      const exact = asExactId(q);
      if (exact !== null) {
        params.push(exact);
        where = `(${where} OR r.id = $2 OR r.post_id = $2)`;
      }
    }

    const countParams = [...params];
    params.push(pageSize, (page - 1) * pageSize);
    const limit = `$${params.length - 1}`;
    const offset = `$${params.length}`;

    // Two queries rather than count(*) OVER (): the window version returns no
    // total at all when the page is past the end.
    const [items, total] = await Promise.all([
      pool.query(`${RECORD_VIEW_SQL} WHERE ${where} ORDER BY r.id LIMIT ${limit} OFFSET ${offset}`, params),
      pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM records r WHERE ${where}`, countParams),
    ]);

    const totalCount = total.rows[0]!.n;
    res.json({
      items: items.rows,
      total: totalCount,
      page,
      pageSize,
      totalPages: Math.ceil(totalCount / pageSize),
    });
  });

  router.get('/:id', async (req, res) => {
    const record = ID_RE.test(req.params.id) ? await records.get(Number(req.params.id)) : null;
    if (!record) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    res.json(record);
  });

  /**
   * PATCH /api/records/:id {postId, name, email, body, version}
   *   200 {result: 'saved' | 'unchanged', record}
   *   400 invalid fields (same rules as CSV rows), or a missing version
   *   404 no such record
   *   409 stale {current}: someone changed it after this user loaded it
   * `id` can't be changed: it's the identity uploads match on.
   */
  router.patch('/:id', async (req, res) => {
    if (!ID_RE.test(req.params.id)) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const id = Number(req.params.id);
    const body = (req.body ?? {}) as Record<string, unknown>;

    if (body.id !== undefined && Number(body.id) !== id) {
      res.status(400).json({
        error: 'id_immutable',
        message: 'id cannot be changed; it is the identifier uploads match on',
      });
      return;
    }
    const version = body.version;
    if (!(typeof version === 'number' && Number.isInteger(version) && version >= 1)) {
      res.status(400).json({
        error: 'bad_version',
        message: 'version (the version you loaded) is required',
      });
      return;
    }
    const validation = validateRecord({ ...body, id });
    if (!validation.ok) {
      res.status(400).json({
        error: 'invalid_fields',
        message: 'Some fields are invalid',
        errors: validation.errors,
      });
      return;
    }

    const { postId, name, email, body: text } = validation.value;
    const outcome = await records.edit(id, { postId, name, email, body: text }, version, clientIdFrom(req));
    switch (outcome.result) {
      case 'not_found':
        res.status(404).json({ error: 'Not found' });
        return;
      case 'stale':
        res.status(409).json({
          error: 'stale',
          message: 'Someone else changed this record after you loaded it',
          current: outcome.current,
        });
        return;
      default:
        res.json(outcome);
    }
  });

  return router;
}
