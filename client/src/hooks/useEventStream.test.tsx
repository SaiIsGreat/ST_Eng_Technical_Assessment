import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLIENT_ID } from '../api/client';
import { useEventStream, type EventHandlers } from './useEventStream';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  private listeners = new Map<string, ((e: MessageEvent) => void)[]>();
  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(name: string, fn: (e: MessageEvent) => void) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]);
  }
  close() {
    this.closed = true;
  }
  emit(name: string, data: unknown) {
    const e = new MessageEvent(name, { data: typeof data === 'string' ? data : JSON.stringify(data) });
    this.listeners.get(name)?.forEach((fn) => fn(e));
  }
}

function Probe({ handlers }: { handlers: EventHandlers }) {
  const status = useEventStream(handlers);
  return <p>status: {status}</p>;
}

beforeEach(() => {
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
});
afterEach(() => vi.unstubAllGlobals());

describe('useEventStream', () => {
  it('connects with this tab id and reports status', () => {
    render(<Probe handlers={{}} />);
    const es = FakeEventSource.instances[0]!;
    expect(es.url).toBe(`/api/events?clientId=${CLIENT_ID}`);
    expect(screen.getByText('status: connecting')).toBeInTheDocument();
    act(() => es.onopen!());
    expect(screen.getByText('status: open')).toBeInTheDocument();
    act(() => es.onerror!());
    expect(screen.getByText('status: reconnecting')).toBeInTheDocument();
  });

  it('passes parsed event data to the matching handler', () => {
    const onChanged = vi.fn();
    render(<Probe handlers={{ 'records:changed': onChanged }} />);
    FakeEventSource.instances[0]!.emit('records:changed', { source: 'edit', ids: [3], by: 'tab-b' });
    expect(onChanged).toHaveBeenCalledWith({ source: 'edit', ids: [3], by: 'tab-b' });
  });

  it('calls reconnected after a drop, but not on the first connect', () => {
    const reconnected = vi.fn();
    render(<Probe handlers={{ reconnected }} />);
    const es = FakeEventSource.instances[0]!;
    act(() => es.onopen!());
    expect(reconnected).not.toHaveBeenCalled();
    act(() => es.onerror!());
    act(() => es.onopen!());
    expect(reconnected).toHaveBeenCalledTimes(1);
  });

  it('uses the latest handlers without reconnecting', () => {
    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = render(<Probe handlers={{ 'conflict:updated': first }} />);
    rerender(<Probe handlers={{ 'conflict:updated': second }} />);
    FakeEventSource.instances[0]!.emit('conflict:updated', { id: 1 });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalled();
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it('survives malformed event data', () => {
    const handler = vi.fn();
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<Probe handlers={{ 'records:changed': handler }} />);
    expect(() => FakeEventSource.instances[0]!.emit('records:changed', '{not json')).not.toThrow();
    expect(handler).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('closes the connection on unmount', () => {
    const { unmount } = render(<Probe handlers={{}} />);
    unmount();
    expect(FakeEventSource.instances[0]!.closed).toBe(true);
  });
});
