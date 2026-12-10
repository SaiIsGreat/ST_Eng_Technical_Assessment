import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError, CLIENT_ID } from '../api/client';
import { DIFF_FIELDS, type ConflictView, type DiffField } from '../api/types';
import { displayText, FIELD_LABELS } from '../lib/format';
import { wordDiff } from '../lib/wordDiff';
import { useToast } from './Toasts';

/**
 * One conflict: what's stored vs what the upload contains, changed fields
 * highlighted. Resolving sends the version shown here (currentVersion), so
 * if the record changed in the meantime the server refuses and the card
 * shows the fresh diff instead of overwriting (DESIGN.md §5).
 */
export function DiffCard({ conflict }: { conflict: ConflictView }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  // When another session changes the record, this card re-renders with a
  // new currentVersion: say so, so the user doesn't decide on autopilot.
  const seenVersion = useRef(conflict.currentVersion);
  useEffect(() => {
    if (conflict.currentVersion !== seenVersion.current) {
      seenVersion.current = conflict.currentVersion;
      setNotice('The stored record just changed. The diff below is up to date.');
    }
  }, [conflict.currentVersion]);

  async function resolve(choice: 'current' | 'incoming') {
    setBusy(true);
    try {
      await api.resolve(conflict.id, choice, conflict.currentVersion);
      toast.push(
        choice === 'incoming'
          ? `Record ${conflict.recordId}: took the uploaded values`
          : `Record ${conflict.recordId}: kept the stored values`,
        'success',
      );
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      if (err.status === 409 && err.body?.error === 'already_resolved') {
        toast.push(`Record ${conflict.recordId}: ${err.message}`, 'info');
      } else if (err.status === 409 && err.body?.error === 'stale') {
        if (err.body.conflict) seenVersion.current = err.body.conflict.currentVersion;
        setNotice('This record changed since you looked. Review the updated diff, then choose again.');
      } else {
        toast.push(err.message ?? 'Could not resolve', 'error');
      }
    } finally {
      setBusy(false);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['conflicts'] }),
        queryClient.invalidateQueries({ queryKey: ['records'] }),
      ]);
    }
  }

  const changed = new Set(conflict.changedFields);
  const fields = showAll ? DIFF_FIELDS : DIFF_FIELDS.filter((f) => changed.has(f));
  const hidden = DIFF_FIELDS.length - conflict.changedFields.length;

  return (
    <article className="diff-card" aria-label={`Conflict for record ${conflict.recordId}`}>
      <header className="diff-head">
        <strong>Record {conflict.recordId}</strong>
        <span className="muted small">
          from {conflict.filename} by {conflict.uploadedBy === CLIENT_ID ? 'you' : conflict.uploadedBy}
        </span>
      </header>

      {notice && (
        <p className="notice notice-warning small" role="status">
          {notice}
        </p>
      )}

      <table className="diff-table">
        <thead>
          <tr>
            <th scope="col">Field</th>
            <th scope="col">Stored (v{conflict.currentVersion})</th>
            <th scope="col">Uploaded</th>
          </tr>
        </thead>
        <tbody>
          {fields.map((f) => (
            <DiffRow key={f} field={f} conflict={conflict} changed={changed.has(f)} />
          ))}
        </tbody>
      </table>
      {hidden > 0 && (
        <button type="button" className="link-btn small" onClick={() => setShowAll((s) => !s)}>
          {showAll ? 'Hide unchanged fields' : `Show ${hidden} unchanged field${hidden === 1 ? '' : 's'}`}
        </button>
      )}

      <div className="row-actions">
        <button type="button" className="btn btn-small" disabled={busy} onClick={() => void resolve('current')}>
          Keep stored
        </button>
        <button
          type="button"
          className="btn btn-small btn-primary"
          disabled={busy}
          onClick={() => void resolve('incoming')}
        >
          Take uploaded
        </button>
      </div>
    </article>
  );
}

function DiffRow({ field, conflict, changed }: { field: DiffField; conflict: ConflictView; changed: boolean }) {
  const before = displayText(String(conflict.current[field]));
  const after = displayText(String(conflict.incoming[field]));
  const parts = changed && field === 'body' ? wordDiff(before, after) : null;

  return (
    <tr className={changed ? 'diff-changed' : undefined}>
      <th scope="row">
        {FIELD_LABELS[field]}
        {changed && <span className="sr-only"> (changed)</span>}
      </th>
      <td className="diff-old">
        {parts
          ? parts.map((p, i) =>
              p.kind === 'added' ? null : p.kind === 'removed' ? <del key={i}>{p.text}</del> : <span key={i}>{p.text}</span>,
            )
          : before}
      </td>
      <td className="diff-new">
        {parts
          ? parts.map((p, i) =>
              p.kind === 'removed' ? null : p.kind === 'added' ? <ins key={i}>{p.text}</ins> : <span key={i}>{p.text}</span>,
            )
          : after}
      </td>
    </tr>
  );
}
