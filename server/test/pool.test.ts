import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPool, type Pool } from '../src/db/pool.js';

let pool: Pool | undefined;
afterEach(async () => {
  await pool?.end();
  pool = undefined;
});

describe('createPool', () => {
  it('handles idle-client errors without throwing (no process crash)', () => {
    const log = vi.fn();
    pool = createPool('postgres://u:p@127.0.0.1:1/db', log);

    // An 'error' event with no listener would throw here.
    expect(() =>
      pool!.emit('error', new Error('terminating connection due to administrator command')),
    ).not.toThrow();
    expect(log).toHaveBeenCalledWith(
      'Idle database connection lost: terminating connection due to administrator command',
    );
  });
});

describe('BIGINT parsing', () => {
  it('returns BIGINT values as numbers', async () => {
    const pg = (await import('pg')).default;
    const parse = pg.types.getTypeParser(pg.types.builtins.INT8);
    expect(parse('42')).toBe(42);
    expect(() => parse('9007199254740993')).toThrow(/safe integer/);
  });
});
