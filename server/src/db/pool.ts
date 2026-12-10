import pg from 'pg';

export type Pool = pg.Pool;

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
