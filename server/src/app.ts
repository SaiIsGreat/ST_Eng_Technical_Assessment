import express, { type ErrorRequestHandler, type Express } from 'express';
import type { Pool } from './db/pool.js';
import type { SseHub } from './events/sseHub.js';
import { conflictsRouter, resolveAllRouter } from './routes/conflicts.js';
import { eventsRouter } from './routes/events.js';
import { recordsRouter } from './routes/records.js';
import { uploadsRouter } from './routes/uploads.js';
import type { ConflictService } from './services/conflictService.js';
import type { RecordService } from './services/recordService.js';
import type { UploadService } from './services/uploadService.js';

export interface AppDeps {
  pool: Pool;
  hub: SseHub;
  uploads: UploadService;
  conflicts: ConflictService;
  records: RecordService;
  /** Resolves if the database is reachable. Defaults to SELECT 1. */
  checkDb?: () => Promise<void>;
}

export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  const checkDb =
    deps.checkDb ??
    (async () => {
      await deps.pool.query('SELECT 1');
    });

  app.get('/api/health', async (_req, res) => {
    try {
      await checkDb();
      res.json({ status: 'ok', db: 'up' });
    } catch {
      res.status(503).json({ status: 'degraded', db: 'down' });
    }
  });

  app.use('/api/events', eventsRouter(deps.hub));
  app.use('/api/uploads', uploadsRouter(deps.pool, deps.uploads));
  app.use('/api/uploads', resolveAllRouter(deps.conflicts));
  app.use('/api/conflicts', conflictsRouter(deps.conflicts));
  app.use('/api/records', recordsRouter(deps.pool, deps.records));

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
    // express.json() rejects malformed bodies; that's the client's mistake.
    if ((err as { type?: string }).type === 'entity.parse.failed') {
      res.status(400).json({ error: 'bad_json', message: 'Request body is not valid JSON' });
      return;
    }
    console.error(err);
    if (res.headersSent) {
      res.end();
      return;
    }
    res.status(500).json({ error: 'internal', message: 'Something went wrong' });
  };
  app.use(errorHandler);

  return app;
}
