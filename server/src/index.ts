import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { migrate } from './db/migrate.js';
import { createPool } from './db/pool.js';
import { SseHub } from './events/sseHub.js';
import { ConflictService } from './services/conflictService.js';
import { RecordService } from './services/recordService.js';
import { UploadService } from './services/uploadService.js';

async function main() {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl);

  const applied = await migrate(pool);
  console.log(
    applied.length ? `Applied migrations: ${applied.join(', ')}` : 'Database schema up to date',
  );

  // An upload still 'processing' at startup was cut off by a crash or
  // restart. Its finished batches are committed; say so instead of leaving
  // it spinning forever.
  const stale = await pool.query(
    `UPDATE uploads SET status = 'failed',
       failure_message = 'Server restarted during import; finished batches were kept'
     WHERE status = 'processing'`,
  );
  if (stale.rowCount) console.log(`Marked ${stale.rowCount} interrupted upload(s) as failed`);

  const hub = new SseHub();
  const conflicts = new ConflictService(pool, hub);
  const app = createApp({
    pool,
    hub,
    uploads: new UploadService(pool, hub),
    conflicts,
    records: new RecordService(pool, hub, conflicts),
  });

  const server = app.listen(config.port, () => {
    console.log(`Server listening on :${config.port}`);
  });

  const shutdown = (signal: string) => {
    console.log(`${signal} received, shutting down`);
    hub.close();
    server.close(() => {
      pool.end().finally(() => process.exit(0));
    });
    // SSE connections stay open; don't wait on them forever.
    server.closeAllConnections();
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
