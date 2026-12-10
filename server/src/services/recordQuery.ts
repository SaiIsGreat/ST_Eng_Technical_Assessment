/** Parsing for GET /api/records (DESIGN.md §7, §9). Pure, so it's unit-tested. */

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;
export const MAX_QUERY_LENGTH = 200;

export interface ListQuery {
  page: number;
  pageSize: number;
  /** Trimmed search text; empty means "list everything". */
  q: string;
}

export type ParseResult = { ok: true; value: ListQuery } | { ok: false; message: string };

type IntResult = { ok: true; value: number } | { ok: false; message: string };

function parsePositiveInt(name: string, raw: unknown, fallback: number, max?: number): IntResult {
  if (raw === undefined || raw === '') return { ok: true, value: fallback };
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    return { ok: false, message: `${name} must be a positive whole number` };
  }
  const n = Number(raw);
  if (n < 1 || (max !== undefined && n > max)) {
    return {
      ok: false,
      message: max ? `${name} must be between 1 and ${max}` : `${name} must be at least 1`,
    };
  }
  return { ok: true, value: n };
}

/**
 * Invalid parameters are rejected with a message instead of being silently
 * clamped: a client asking for pageSize=5000 has a bug worth surfacing.
 * A page past the end is valid and simply returns no items.
 */
export function parseListQuery(query: Record<string, unknown>): ParseResult {
  const page = parsePositiveInt('page', query.page, 1);
  if (!page.ok) return page;
  const pageSize = parsePositiveInt('pageSize', query.pageSize, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
  if (!pageSize.ok) return pageSize;

  const rawQ = query.q ?? '';
  if (typeof rawQ !== 'string') return { ok: false, message: 'q must be a single string' };
  const q = rawQ.trim();
  if (q.length > MAX_QUERY_LENGTH) {
    return { ok: false, message: `q must be at most ${MAX_QUERY_LENGTH} characters` };
  }
  return { ok: true, value: { page: page.value, pageSize: pageSize.value, q } };
}

/**
 * Escapes LIKE wildcards so user text matches literally: searching "50%"
 * must not match "500", and "_" must not match any character.
 * Use with ESCAPE '\'.
 */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** A search that is a plain number also matches id / postId exactly. */
export function asExactId(q: string): number | null {
  if (!/^\d{1,10}$/.test(q)) return null;
  const n = Number(q);
  return n >= 1 && n <= 2_147_483_647 ? n : null;
}
