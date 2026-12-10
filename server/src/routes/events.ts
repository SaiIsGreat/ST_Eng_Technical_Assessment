import { Router } from 'express';
import type { SseHub } from '../events/sseHub.js';
import { clientIdFrom } from './clientId.js';

export function eventsRouter(hub: SseHub): Router {
  const router = Router();
  router.get('/', (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no', // tell nginx not to buffer
    });
    res.flushHeaders();
    hub.add({ clientId: clientIdFrom(req), res });
  });
  return router;
}
