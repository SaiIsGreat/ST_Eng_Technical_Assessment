import { describe, expect, it } from 'vitest';
import {
  asExactId,
  DEFAULT_PAGE_SIZE,
  escapeLike,
  MAX_PAGE_SIZE,
  MAX_QUERY_LENGTH,
  parseListQuery,
} from '../src/services/recordQuery.js';

describe('parseListQuery', () => {
  it('uses defaults when nothing is given', () => {
    expect(parseListQuery({})).toEqual({
      ok: true,
      value: { page: 1, pageSize: DEFAULT_PAGE_SIZE, q: '' },
    });
  });

  it('treats empty strings as defaults', () => {
    expect(parseListQuery({ page: '', pageSize: '', q: '' })).toEqual({
      ok: true,
      value: { page: 1, pageSize: DEFAULT_PAGE_SIZE, q: '' },
    });
  });

  it('reads page, pageSize and q', () => {
    expect(parseListQuery({ page: '3', pageSize: '50', q: 'abc' })).toEqual({
      ok: true,
      value: { page: 3, pageSize: 50, q: 'abc' },
    });
  });

  it('accepts a very large page (past the end is not an error)', () => {
    expect(parseListQuery({ page: '99999' })).toMatchObject({ ok: true, value: { page: 99999 } });
  });

  it('accepts pageSize at the maximum', () => {
    expect(parseListQuery({ pageSize: String(MAX_PAGE_SIZE) })).toMatchObject({ ok: true });
  });

  it.each(['0', '-1', 'abc', '1.5', ' 2', '1e2'])('rejects page=%j', (page) => {
    expect(parseListQuery({ page })).toEqual({ ok: false, message: expect.stringContaining('page') });
  });

  it.each(['0', String(MAX_PAGE_SIZE + 1), '5000', 'x'])('rejects pageSize=%j', (pageSize) => {
    expect(parseListQuery({ pageSize })).toEqual({
      ok: false,
      message: expect.stringContaining('pageSize'),
    });
  });

  it('rejects a repeated parameter (arrives as an array)', () => {
    expect(parseListQuery({ page: ['1', '2'] }).ok).toBe(false);
    expect(parseListQuery({ q: ['a', 'b'] })).toEqual({
      ok: false,
      message: 'q must be a single string',
    });
  });

  it('trims the search text', () => {
    expect(parseListQuery({ q: '  gardner  ' })).toMatchObject({ value: { q: 'gardner' } });
  });

  it('treats whitespace-only search as no search', () => {
    expect(parseListQuery({ q: '   ' })).toMatchObject({ value: { q: '' } });
  });

  it('enforces the search length limit at the boundary', () => {
    expect(parseListQuery({ q: 'a'.repeat(MAX_QUERY_LENGTH) }).ok).toBe(true);
    expect(parseListQuery({ q: 'a'.repeat(MAX_QUERY_LENGTH + 1) }).ok).toBe(false);
  });
});

describe('escapeLike', () => {
  it.each([
    ['plain', 'plain'],
    ['50%', '50\\%'],
    ['a_b', 'a\\_b'],
    ['back\\slash', 'back\\\\slash'],
    ['%_\\', '\\%\\_\\\\'],
  ])('escapes %j as %j', (input, expected) => {
    expect(escapeLike(input)).toBe(expected);
  });
});

describe('asExactId', () => {
  it.each([
    ['1', 1],
    ['500', 500],
    ['2147483647', 2147483647],
  ])('treats %j as id %d', (q, id) => {
    expect(asExactId(q)).toBe(id);
  });

  it.each(['0', '2147483648', '99999999999', 'abc', '1a', '-1', '1.0', ''])(
    'does not treat %j as an id',
    (q) => {
      expect(asExactId(q)).toBeNull();
    },
  );
});
