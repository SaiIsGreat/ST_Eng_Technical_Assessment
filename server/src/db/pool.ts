import pg from 'pg';

export type Pool = pg.Pool;

// node-postgres returns BIGINT (e.g. BIGSERIAL ids, count(*)) as strings,
// because JS numbers can't hold every 64-bit value. Ours stay far below
// 2^53, and comparing "5" with 5 is a silent bug, so parse them as numbers.
pg.types.setTypeParser(pg.types.builtins.INT8, (value) => {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Error(`BIGINT ${value} exceeds safe integer range`);
  return n;
});

export function createPool(
  connectionString: string,
  log: (msg: string) => void = console.error,
): Pool {
  const pool = new pg.Pool({ connectionString, max: 10 });
  // When the database drops an idle connection (restart, failover, admin kill),
  // pg emits 'error' on the pool. Without a listener Node treats it as an
  // unhandled error and crashes the process. The pool discards the dead client
  // and opens a new one on the next query, so logging is all that's needed.
  pool.on('error', (err) => {
    log(`Idle database connection lost: ${err.message}`);
  });
  return pool;
}
