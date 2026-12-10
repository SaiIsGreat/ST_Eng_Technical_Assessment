import type { Response } from 'express';

export interface SseClient {
  clientId: string;
  res: Pick<Response, 'write' | 'on'>;
}

/**
 * Keeps the open Server-Sent Events connections and broadcasts to them
 * (DESIGN.md §7). Every connected tab gets every event: this is a shared
 * dataset, so all collaborators see uploads, conflicts and edits.
 *
 * Each event gets an increasing id. Missed events are not replayed: a tab
 * that reconnects refetches current state over REST, which is simpler and
 * can't drift.
 */
export class SseHub {
  private readonly clients = new Set<SseClient>();
  private nextId = 1;
  private heartbeat?: NodeJS.Timeout;

  constructor(private readonly heartbeatMs = 20_000) {}

  /** Registers a response whose SSE headers have already been sent. */
  add(client: SseClient): () => void {
    this.clients.add(client);
    // Tell EventSource to retry quickly if the connection drops.
    client.res.write('retry: 3000\n\n');
    this.sendTo(client, 'hello', { clientId: client.clientId, connected: this.clients.size });
    this.startHeartbeat();
    const remove = () => {
      this.clients.delete(client);
      if (this.clients.size === 0) this.stopHeartbeat();
    };
    client.res.on('close', remove);
    return remove;
  }

  broadcast(event: string, data: unknown): void {
    const frame = this.frame(event, data);
    for (const c of this.clients) c.res.write(frame);
  }

  get size(): number {
    return this.clients.size;
  }

  close(): void {
    this.stopHeartbeat();
    this.clients.clear();
  }

  private sendTo(client: SseClient, event: string, data: unknown): void {
    client.res.write(this.frame(event, data));
  }

  private frame(event: string, data: unknown): string {
    // JSON.stringify never emits raw newlines, so one data: line is enough.
    return `id: ${this.nextId++}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  }

  private startHeartbeat(): void {
    if (this.heartbeat || this.heartbeatMs <= 0) return;
    // A comment line keeps proxies from closing idle connections.
    this.heartbeat = setInterval(() => {
      for (const c of this.clients) c.res.write(':ping\n\n');
    }, this.heartbeatMs);
    this.heartbeat.unref();
  }

  private stopHeartbeat(): void {
    clearInterval(this.heartbeat);
    this.heartbeat = undefined;
  }
}
