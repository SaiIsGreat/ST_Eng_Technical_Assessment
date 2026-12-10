import { Router } from 'express';
import type { Pool } from '../db/pool.js';
import { asExactId, escapeLike, parseListQuery } from '../services/recordQuery.js';

// Must match the records_search_trgm index expression exactly for the index
// to be used (migrations/001_init.sql).
const SEARCH_EXPR = `(name || ' ' || email || ' ' || body)`;

export function recordsRouter(pool: Pool): Router {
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
        where = `(${where} OR id = $2 OR post_id = $2)`;
      }
    }

    const countParams = [...params];
    params.push(pageSize, (page - 1) * pageSize);
    const limit = `$${params.length - 1}`;
    const offset = `$${params.length}`;

    // Two queries rather than count(*) OVER (): the window version returns no
    // total at all when the page is past the end.
    const [items, total] = await Promise.all([
      pool.query(
        `SELECT r.id, r.post_id AS "postId", r.name, r.email, r.body, r.version,
                r.updated_at AS "updatedAt", r.updated_by AS "updatedBy",
                EXISTS (SELECT 1 FROM conflicts c
                        WHERE c.record_id = r.id AND c.status = 'pending')
                  AS "hasPendingConflict"
         FROM records r
         WHERE ${where}
         ORDER BY r.id
         LIMIT ${limit} OFFSET ${offset}`,
        params,
      ),
      pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM records WHERE ${where}`, countParams),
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

  return router;
}
