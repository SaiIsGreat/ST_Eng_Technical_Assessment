import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useRef, useState } from 'react';
import { CLIENT_ID } from './api/client';
import { ConflictPanel, useConflicts } from './components/ConflictPanel';
import { RecordsTable } from './components/RecordsTable';
import { useToast } from './components/Toasts';
import { ActivityFeed, UploadPanel } from './components/UploadPanel';
import { useEventStream, type StreamStatus } from './hooks/useEventStream';
import { useUploadActivity } from './hooks/useUploadActivity';
import { plural } from './lib/format';

const HIGHLIGHT_MS = 4000;

export function App() {
  const queryClient = useQueryClient();
  const toast = useToast();
  const uploads = useUploadActivity();
  const [panelOpen, setPanelOpen] = useState(false);
  const pendingCount = useConflicts(1).data?.total ?? 0;
  const recentlyChanged = useRecentlyChanged();

  const refresh = useCallback(
    (...keys: string[]) => keys.forEach((k) => void queryClient.invalidateQueries({ queryKey: [k] })),
    [queryClient],
  );
  const who = (id: string) => (id === CLIENT_ID ? 'You' : id);

  // Every server event maps to "refetch what it affects". Simple, and it
  // can't drift from the server the way patching cached data by hand can.
  const status = useEventStream({
    'upload:started': uploads.started,
    'upload:progress': uploads.progress,
    'upload:failed': uploads.failed,
    'upload:completed': (e) => {
      uploads.completed(e);
      refresh('upload');
      if (e.clientId !== CLIENT_ID && e.inserted > 0) {
        toast.push(`${e.clientId} imported ${plural(e.inserted, 'new record')} from ${e.filename}`);
      }
    },
    'records:changed': (e) => {
      refresh('records');
      if (e.by !== CLIENT_ID && e.ids) recentlyChanged.add(e.ids);
    },
    'conflict:detected': (e) => {
      refresh('conflicts', 'records', 'upload');
      toast.push(`${who(e.by)} uploaded ${e.filename}: ${plural(e.count, 'conflict')} to review`, 'warning');
      setPanelOpen(true);
    },
    // 'upload' too: the upload summary counts down its pending conflicts.
    'conflict:updated': () => refresh('conflicts', 'upload'),
    'conflict:resolved': (e) => {
      refresh('conflicts', 'records', 'upload');
      if (e.by !== CLIENT_ID) {
        const what =
          e.status === 'took_incoming' ? 'took the uploaded values' : e.status === 'kept_current' ? 'kept the stored values' : 'closed it (already matches)';
        toast.push(`${e.by} resolved record ${e.recordId}: ${what}`);
      }
    },
    'conflict:bulk-resolved': (e) => {
      refresh('conflicts', 'records', 'upload');
      if (e.by !== CLIENT_ID) {
        toast.push(`${e.by} resolved ${e.resolved + e.superseded} conflicts at once (${e.choice === 'incoming' ? 'took uploaded' : 'kept stored'})`);
      }
    },
    // Events sent while we were disconnected are gone: refetch everything.
    reconnected: () => void queryClient.invalidateQueries(),
  });

  return (
    <div className={`app${panelOpen ? ' panel-open' : ''}`}>
      <header className="topbar">
        <h1>CSV Collaboration</h1>
        <div className="topbar-right">
          <LiveStatus status={status} />
          <span className="tag" title="This tab's name in other sessions">
            you are {CLIENT_ID}
          </span>
          <button
            type="button"
            className={`btn${pendingCount ? ' btn-warn' : ''}`}
            onClick={() => setPanelOpen((o) => !o)}
            aria-expanded={panelOpen}
          >
            Conflicts <span className="count">{pendingCount}</span>
          </button>
        </div>
      </header>

      <main className="layout">
        <div className="side">
          <UploadPanel activity={uploads.activity} onReviewConflicts={() => setPanelOpen(true)} />
          <ActivityFeed activity={uploads.activity} />
        </div>
        <RecordsTable recentlyChanged={recentlyChanged.ids} onShowConflicts={() => setPanelOpen(true)} />
      </main>

      <ConflictPanel open={panelOpen} onClose={() => setPanelOpen(false)} />
    </div>
  );
}

function LiveStatus({ status }: { status: StreamStatus }) {
  const label = status === 'open' ? 'Live' : status === 'connecting' ? 'Connecting…' : 'Reconnecting…';
  return (
    <span className={`live live-${status}`} role="status" title="Real-time connection to the server">
      <span className="dot" aria-hidden="true" />
      {label}
    </span>
  );
}

/** Ids changed by other sessions in the last few seconds, for row highlights. */
function useRecentlyChanged() {
  const [ids, setIds] = useState<ReadonlySet<number>>(new Set());
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const add = useCallback((changed: number[]) => {
    setIds((prev) => new Set([...prev, ...changed]));
    for (const id of changed) {
      clearTimeout(timers.current.get(id));
      timers.current.set(
        id,
        setTimeout(() => {
          timers.current.delete(id);
          setIds((prev) => {
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
        }, HIGHLIGHT_MS),
      );
    }
  }, []);
  return { ids, add };
}
