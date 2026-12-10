import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api, ApiError, CLIENT_ID } from '../api/client';
import type { ConflictView } from '../api/types';
import { plural } from '../lib/format';
import { DiffCard } from './DiffCard';
import { useToast } from './Toasts';

const PAGE_SIZE = 20;

export function useConflicts(page: number) {
  return useQuery({
    queryKey: ['conflicts', { page }],
    queryFn: ({ signal }) => api.conflicts({ page, pageSize: PAGE_SIZE }, signal),
    placeholderData: keepPreviousData,
  });
}

interface Props {
  open: boolean;
  onClose: () => void;
}

/**
 * Every tab sees every pending conflict (DESIGN.md §5 rule 2). The list is
 * refetched whenever an SSE event says conflicts changed, so a resolution
 * in one tab disappears from the other within milliseconds.
 */
export function ConflictPanel({ open, onClose }: Props) {
  const [page, setPage] = useState(1);
  const conflicts = useConflicts(page);
  const data = conflicts.data;

  // If the last conflict on this page was resolved, step back a page.
  useEffect(() => {
    if (data && page > 1 && page > data.totalPages) setPage(Math.max(1, data.totalPages));
  }, [data, page]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const groups = groupByUpload(data?.items ?? []);

  return (
    <aside className="conflict-panel" aria-label="Conflicts">
      <header className="panel-head">
        <h2>
          Conflicts{' '}
          {data && <span className="muted small">{plural(data.total, 'pending', 'pending')}</span>}
        </h2>
        <button type="button" className="icon-btn" aria-label="Close conflicts" onClick={onClose}>
          ×
        </button>
      </header>

      <p className="small muted panel-intro">
        An upload changed records that already exist. Nothing changes until someone decides. Decisions here
        show up in every open tab.
      </p>

      {conflicts.isError && (
        <p className="notice notice-error" role="alert">
          Could not load conflicts.
        </p>
      )}
      {data && data.total === 0 && <p className="empty">No pending conflicts. 🎉</p>}

      {groups.map(([uploadId, items]) => (
        <section key={uploadId} className="conflict-group">
          <UploadGroupHeader uploadId={uploadId} sample={items[0]!} count={items.length} />
          {items.map((c) => (
            <DiffCard key={c.id} conflict={c} />
          ))}
        </section>
      ))}

      {data && data.totalPages > 1 && (
        <nav className="pager" aria-label="Conflict pages">
          <button type="button" className="btn btn-small" disabled={page <= 1} onClick={() => setPage(page - 1)}>
            ‹ Prev
          </button>
          <span className="small">
            Page {page} of {data.totalPages}
          </span>
          <button
            type="button"
            className="btn btn-small"
            disabled={page >= data.totalPages}
            onClick={() => setPage(page + 1)}
          >
            Next ›
          </button>
        </nav>
      )}
    </aside>
  );
}

function groupByUpload(items: ConflictView[]): [string, ConflictView[]][] {
  const map = new Map<string, ConflictView[]>();
  for (const c of items) map.set(c.uploadId, [...(map.get(c.uploadId) ?? []), c]);
  return [...map.entries()];
}

function UploadGroupHeader({ uploadId, sample, count }: { uploadId: string; sample: ConflictView; count: number }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  async function resolveAll(choice: 'current' | 'incoming') {
    setBusy(true);
    try {
      const r = await api.resolveAll(uploadId, choice);
      const parts = [`${r.resolved + r.superseded} resolved`];
      if (r.stale) parts.push(`${r.stale} changed since the upload and need individual review`);
      if (r.alreadyResolved) parts.push(`${r.alreadyResolved} already resolved by someone else`);
      toast.push(`${sample.filename}: ${parts.join(', ')}`, r.stale ? 'warning' : 'success');
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : 'Bulk resolve failed', 'error');
    } finally {
      setBusy(false);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['conflicts'] }),
        queryClient.invalidateQueries({ queryKey: ['records'] }),
      ]);
    }
  }

  return (
    <header className="group-head">
      <div>
        <strong>{sample.filename}</strong>{' '}
        <span className="muted small">
          by {sample.uploadedBy === CLIENT_ID ? 'you' : sample.uploadedBy} · {plural(count, 'conflict')} on this page
        </span>
      </div>
      <div className="row-actions">
        <button type="button" className="btn btn-small" disabled={busy} onClick={() => void resolveAll('current')}>
          Keep all stored
        </button>
        <button type="button" className="btn btn-small" disabled={busy} onClick={() => void resolveAll('incoming')}>
          Take all uploaded
        </button>
      </div>
    </header>
  );
}
