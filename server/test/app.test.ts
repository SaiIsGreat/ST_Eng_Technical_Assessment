import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp, type AppDeps } from '../src/app.js';
import { SseHub } from '../src/events/sseHub.js';

function app(checkDb: () => Promise<void>) {
  return createApp({
    pool: {} as AppDeps['pool'],
    uploads: {} as AppDeps['uploads'],
    conflicts: {} as AppDeps['conflicts'],
    records: {} as AppDeps['records'],
    hub: new SseHub(0),
    checkDb,
  });
}

describe('GET /api/health', () => {
  it('returns 200 when the database is reachable', async () => {
    const res = await request(app(async () => {})).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', db: 'up' });
  });

  it('returns 503 when the database check fails', async () => {
    const res = await request(
      app(async () => {
        throw new Error('connection refused');
      }),
    ).get('/api/health');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'degraded', db: 'down' });
  });
});

describe('unknown API routes', () => {
  it('return JSON 404', async () => {
    const res = await request(app(async () => {})).get('/api/nope');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Not found' });
  });
});
