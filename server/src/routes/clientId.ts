import type { Request } from 'express';

const CLIENT_ID_RE = /^[\w-]{1,64}$/;

/**
 * Identifies the browser tab making a request (a random id kept in
 * sessionStorage). Not authentication: it only labels who uploaded or
 * resolved something. EventSource can't send headers, so the SSE route
 * reads it from the query string.
 */
export function clientIdFrom(req: Request): string {
  const value = req.get('x-client-id') ?? req.query.clientId;
  return typeof value === 'string' && CLIENT_ID_RE.test(value) ? value : 'anonymous';
}
