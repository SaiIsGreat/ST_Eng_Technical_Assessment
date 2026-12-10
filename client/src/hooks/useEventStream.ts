import { useEffect, useRef, useState } from 'react';
import { CLIENT_ID } from '../api/client';
import { SERVER_EVENTS, type ServerEvents } from '../api/types';

export type StreamStatus = 'connecting' | 'open' | 'reconnecting';

export type EventHandlers = {
  [K in keyof ServerEvents]?: (data: ServerEvents[K]) => void;
} & {
  /** Called when the stream comes back after a drop: refetch, don't replay. */
  reconnected?: () => void;
};

/**
 * Subscribes to the server's SSE stream. EventSource reconnects by itself;
 * events missed while disconnected are not replayed, so `reconnected` lets
 * the app refetch current state instead (DESIGN.md §7).
 */
export function useEventStream(handlers: EventHandlers, url = '/api/events'): StreamStatus {
  const [status, setStatus] = useState<StreamStatus>('connecting');
  // Keep the latest handlers without reconnecting when they change.
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(() => {
    const source = new EventSource(`${url}?clientId=${encodeURIComponent(CLIENT_ID)}`);
    let dropped = false;

    source.onopen = () => {
      setStatus('open');
      if (dropped) handlersRef.current.reconnected?.();
      dropped = false;
    };
    source.onerror = () => {
      dropped = true;
      setStatus('reconnecting');
    };

    for (const name of SERVER_EVENTS) {
      source.addEventListener(name, (e) => {
        const handler = handlersRef.current[name] as ((d: unknown) => void) | undefined;
        if (!handler) return;
        try {
          handler(JSON.parse((e as MessageEvent<string>).data));
        } catch (err) {
          console.error(`Bad ${name} event`, err);
        }
      });
    }
    return () => source.close();
  }, [url]);

  return status;
}
