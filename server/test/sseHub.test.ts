import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SseHub } from '../src/events/sseHub.js';

class FakeRes extends EventEmitter {
  chunks: string[] = [];
  write(chunk: string) {
    this.chunks.push(chunk);
    return true;
  }
  get text() {
    return this.chunks.join('');
  }
}

function connect(hub: SseHub, clientId = 'tab-a') {
  const res = new FakeRes();
  const remove = hub.add({ clientId, res: res as never });
  return { res, remove };
}

afterEach(() => vi.useRealTimers());

describe('SseHub', () => {
  it('sends a retry hint and a hello event on connect', () => {
    const hub = new SseHub(0);
    const { res } = connect(hub);
    expect(res.chunks[0]).toBe('retry: 3000\n\n');
    expect(res.chunks[1]).toBe('id: 1\nevent: hello\ndata: {"clientId":"tab-a","connected":1}\n\n');
  });

  it('broadcasts to every connected client with increasing ids', () => {
    const hub = new SseHub(0);
    const a = connect(hub, 'a');
    const b = connect(hub, 'b');
    hub.broadcast('records:changed', { count: 2 });
    const frame = 'event: records:changed\ndata: {"count":2}\n\n';
    expect(a.res.text).toContain(`id: 3\n${frame}`);
    expect(b.res.text).toContain(`id: 3\n${frame}`);
  });

  it('keeps multi-line strings on one data line', () => {
    const hub = new SseHub(0);
    const { res } = connect(hub);
    hub.broadcast('x', { body: 'line1\nline2' });
    expect(res.chunks.at(-1)).toBe('id: 2\nevent: x\ndata: {"body":"line1\\nline2"}\n\n');
  });

  it('stops sending to a client once its connection closes', () => {
    const hub = new SseHub(0);
    const a = connect(hub, 'a');
    const b = connect(hub, 'b');
    a.res.emit('close');
    expect(hub.size).toBe(1);
    const before = a.res.chunks.length;
    hub.broadcast('x', {});
    expect(a.res.chunks.length).toBe(before);
    expect(b.res.chunks.at(-1)).toContain('event: x');
  });

  it('sends heartbeats while clients are connected and stops when none are', () => {
    vi.useFakeTimers();
    const hub = new SseHub(1000);
    const { res } = connect(hub);
    vi.advanceTimersByTime(2500);
    expect(res.chunks.filter((c) => c === ':ping\n\n')).toHaveLength(2);
    res.emit('close');
    vi.advanceTimersByTime(5000);
    expect(res.chunks.filter((c) => c === ':ping\n\n')).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('broadcasting with no clients is a no-op', () => {
    expect(() => new SseHub(0).broadcast('x', {})).not.toThrow();
  });
});
