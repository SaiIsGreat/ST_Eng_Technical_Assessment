import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { migrate } from './db/migrate.js';
import { createPool } from './db/pool.js';

async function main() {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl);

  const applied = await migrate(pool);
  console.log(
    applied.length ? `Applied migrations: ${applied.join(', ')}` : 'Database schema up to date',
  );

  const app = createApp({
    checkDb: async () => {
      await pool.query('SELECT 1');
    },
  });

  const server = app.listen(config.port, () => {
    console.log(`Server listening on :${config.port}`);
  });

  const shutdown = (signal: string) => {
    console.log(`${signal} received, shutting down`);
    server.close(() => {
      pool.end().finally(() => process.exit(0));
    });
    // SSE connections stay open; don't wait on them forever.
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
