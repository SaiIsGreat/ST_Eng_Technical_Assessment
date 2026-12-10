import { useQuery } from '@tanstack/react-query';
import { useRef, useState, type DragEvent } from 'react';
import { api, ApiError, CLIENT_ID, uploadCsv } from '../api/client';
import type { ApiErrorBody, UploadAccepted, UploadDetail } from '../api/types';
import { plural } from '../lib/format';
import type { ActivityMap } from '../hooks/useUploadActivity';
import { ProgressBar } from './ProgressBar';

const MAX_BYTES = 10 * 1024 * 1024;

type Phase =
  | { kind: 'idle' }
  | { kind: 'sending'; filename: string; fraction: number }
  | { kind: 'rejected'; filename: string; error: ApiErrorBody }
  | { kind: 'accepted'; filename: string; accepted: UploadAccepted };

interface Props {
  activity: ActivityMap;
  onReviewConflicts: () => void;
  /** Injectable for tests. */
  upload?: typeof uploadCsv;
}

/**
 * Two phases of progress (DESIGN.md §4): bytes sent (XHR upload events),
 * then rows written (SSE upload:progress). The upload's status is also
 * polled until it finishes, so the panel completes even if the SSE
 * connection drops mid-import.
 */
export function UploadPanel({ activity, onReviewConflicts, upload = uploadCsv }: Props) {
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  // Only block while bytes are in flight: the server handles several uploads
  // at once, and a dropped SSE connection must never leave the panel stuck.
  const busy = phase.kind === 'sending';

  async function start(file: File) {
    // Same checks as the server, for instant feedback. The server re-checks.
    if (!file.name.toLowerCase().endsWith('.csv')) {
      setPhase({ kind: 'rejected', filename: file.name, error: { error: 'not_csv', message: 'Only .csv files are accepted' } });
      return;
    }
    if (file.size > MAX_BYTES) {
      setPhase({
        kind: 'rejected',
        filename: file.name,
        error: { error: 'file_too_large', message: 'Files must be 10 MB or smaller' },
      });
      return;
    }
    setPhase({ kind: 'sending', filename: file.name, fraction: 0 });
    try {
      const accepted = await upload(file, (fraction) =>
        setPhase((p) => (p.kind === 'sending' ? { ...p, fraction } : p)),
      );
      setPhase({ kind: 'accepted', filename: file.name, accepted });
    } catch (err) {
      const body =
        err instanceof ApiError && err.body ? err.body : { error: 'network', message: 'Upload failed. Is the server running?' };
      setPhase({ kind: 'rejected', filename: file.name, error: body });
    } finally {
      if (inputRef.current) inputRef.current.value = '';
    }
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files[0];
    if (file && !busy) void start(file);
  }

  return (
    <section className="card upload-panel" aria-labelledby="upload-heading">
      <h2 id="upload-heading">Upload CSV</h2>
      <div
        className={`dropzone${dragging ? ' dragging' : ''}${busy ? ' disabled' : ''}`}
        onDragOver={(e) => {
          e.preventDefault();
          if (!busy) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
      >
        <p>
          Drop a .csv file here or{' '}
          <button type="button" className="link-btn" disabled={busy} onClick={() => inputRef.current?.click()}>
            choose a file
          </button>
        </p>
        <p className="muted small">Columns: postId, id, name, email, body · up to 10 MB</p>
        <input
          ref={inputRef}
          type="file"
          accept=".csv,text/csv"
          hidden
          data-testid="file-input"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void start(file);
          }}
        />
      </div>

      {phase.kind === 'sending' && <ProgressBar value={phase.fraction} label={`Uploading ${phase.filename}`} />}
      {phase.kind === 'rejected' && <Rejected filename={phase.filename} error={phase.error} />}
      {phase.kind === 'accepted' && (
        <Accepted
          key={phase.accepted.uploadId}
          filename={phase.filename}
          accepted={phase.accepted}
          activity={activity}
          onReviewConflicts={onReviewConflicts}
        />
      )}
    </section>
  );
}

function Rejected({ filename, error }: { filename: string; error: ApiErrorBody }) {
  return (
    <div className="notice notice-error" role="alert">
      <strong>{filename} was not imported.</strong> {error.message ?? error.error}
      {error.line ? <span className="muted"> (line {error.line})</span> : null}
      <p className="small muted">Nothing from this file was saved. Fix it and upload again.</p>
    </div>
  );
}

function Accepted({
  filename,
  accepted,
  activity,
  onReviewConflicts,
}: {
  filename: string;
  accepted: UploadAccepted;
  activity: ActivityMap;
  onReviewConflicts: () => void;
}) {
  const live = activity[accepted.uploadId];
  const detail = useQuery({
    queryKey: ['upload', accepted.uploadId],
    queryFn: ({ signal }) => api.upload(accepted.uploadId, signal),
    // Poll as a fallback until finished; SSE normally gets there first.
    refetchInterval: (q) => (q.state.data && q.state.data.status !== 'processing' ? false : 1500),
  });

  const d = detail.data;
  const finished = (d && d.status !== 'processing') || (live && live.status !== 'processing');
  if (!finished) {
    const processed = live?.processed ?? (d ? d.inserted + d.unchanged + d.conflicted + d.alreadyPending + d.invalid : accepted.invalid);
    return <ProgressBar value={accepted.total ? processed / accepted.total : 0} label={`Importing ${filename}`} />;
  }
  if ((d?.status ?? live?.status) === 'failed') {
    return (
      <div className="notice notice-error" role="alert">
        <strong>Import of {filename} failed.</strong> {d?.failureMessage ?? live?.message}
      </div>
    );
  }
  // Prefer the fetched row (complete); fall back to the SSE summary.
  const counts = d && d.status === 'completed' ? d : live?.result;
  if (!counts) return <ProgressBar value={1} label={`Importing ${filename}`} />;
  return (
    <UploadSummary
      filename={filename}
      uploadId={accepted.uploadId}
      counts={counts}
      warnings={accepted.warnings}
      detail={d}
      onReviewConflicts={onReviewConflicts}
    />
  );
}

interface Counts {
  total: number;
  inserted: number;
  unchanged: number;
  conflicted: number;
  alreadyPending: number;
  invalid: number;
}

function UploadSummary({
  filename,
  uploadId,
  counts,
  warnings,
  detail,
  onReviewConflicts,
}: {
  filename: string;
  uploadId: string;
  counts: Counts;
  warnings: string[];
  detail?: UploadDetail;
  onReviewConflicts: () => void;
}) {
  // "conflicted" is what the import found; the live count drops as anyone
  // resolves them. Before the fetched row arrives, nothing has been resolved.
  const toReview = detail?.status === 'completed' ? detail.pendingConflicts : counts.conflicted;
  return (
    <div className="summary" aria-label="Upload summary">
      <p>
        <strong>{filename}</strong>: {plural(counts.total, 'row')} processed
      </p>
      <ul className="chips">
        <li className="chip chip-ok">{plural(counts.inserted, 'new record')}</li>
        <li className="chip">{counts.unchanged.toLocaleString()} unchanged</li>
        <li className={`chip${toReview ? ' chip-warn' : counts.conflicted ? ' chip-ok' : ''}`}>
          {plural(counts.conflicted, 'conflict')}
          {counts.conflicted > 0 && (toReview > 0 ? ` · ${toReview.toLocaleString()} to review` : ' · all resolved')}
        </li>
        {counts.alreadyPending > 0 && <li className="chip">{counts.alreadyPending.toLocaleString()} already pending</li>}
        <li className={`chip${counts.invalid ? ' chip-error' : ''}`}>{plural(counts.invalid, 'invalid row')}</li>
      </ul>

      {warnings.map((w) => (
        <p key={w} className="notice notice-warning">
          {w}
        </p>
      ))}

      {toReview > 0 && (
        <button type="button" className="btn btn-primary" onClick={onReviewConflicts}>
          Review {plural(toReview, 'conflict')}
        </button>
      )}

      {counts.invalid > 0 && <RejectedRows uploadId={uploadId} invalid={counts.invalid} detail={detail} />}
    </div>
  );
}

/**
 * Rows skipped by validation, below a divider so they read apart from what
 * was imported. The rest of the file is already in, so dismissing only hides
 * this notice; the "invalid rows" chip above stays as the record.
 */
function RejectedRows({ uploadId, invalid, detail }: { uploadId: string; invalid: number; detail?: UploadDetail }) {
  const [dismissed, setDismissed] = useState(false);
  const errorsByCode = detail?.errors.countsByCode ?? {};
  const details = detail?.errors.details ?? [];

  if (dismissed) {
    return (
      <p className="rejected small muted">
        {plural(invalid, 'skipped row')} hidden.{' '}
        <button type="button" className="link-btn" onClick={() => setDismissed(false)}>
          Show
        </button>
      </p>
    );
  }
  return (
    <section className="rejected" aria-label="Rejected rows">
      <div className="rejected-head">
        <strong>Why {invalid === 1 ? 'one row was' : `${invalid.toLocaleString()} rows were`} skipped</strong>
        <button type="button" className="btn btn-small" onClick={() => setDismissed(true)}>
          Dismiss
        </button>
      </div>
      <p className="small muted">Everything else in the file was imported. These rows were not saved.</p>
      <details className="errors">
        <summary>Details</summary>
        <ul className="small">
          {Object.entries(errorsByCode).map(([code, n]) => (
            <li key={code}>
              {n.toLocaleString()} × {code.replace(/_/g, ' ')}
            </li>
          ))}
        </ul>
        <table className="error-table small">
          <thead>
            <tr>
              <th>Line</th>
              <th>Problem</th>
            </tr>
          </thead>
          <tbody>
            {details.slice(0, 10).map((e, i) => (
              <tr key={`${e.line}-${i}`}>
                <td>{e.line}</td>
                <td>{e.message}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {details.length > 10 && <p className="small muted">Showing 10 of {details.length.toLocaleString()}.</p>}
        <a className="btn" href={api.errorsCsvUrl(uploadId)} download>
          Download rejected rows (.csv)
        </a>
        <p className="small muted">Fix the rows in that file and upload it: only those rows will change.</p>
      </details>
    </section>
  );
}

/** Uploads by other tabs, so collaborators see what's happening. */
export function ActivityFeed({ activity }: { activity: ActivityMap }) {
  const others = Object.values(activity)
    .filter((a) => a.clientId !== CLIENT_ID)
    .sort((a, b) => b.at - a.at)
    .slice(0, 5);
  if (others.length === 0) return null;
  return (
    <section className="card activity" aria-label="Other sessions">
      <h2>Other sessions</h2>
      <ul>
        {others.map((a) => (
          <li key={a.uploadId}>
            <span className="tag">{a.clientId}</span>{' '}
            {a.status === 'processing' && (
              <>
                is uploading <strong>{a.filename}</strong> ({Math.round((a.processed / Math.max(a.total, 1)) * 100)}%)
              </>
            )}
            {a.status === 'completed' && a.result && (
              <>
                uploaded <strong>{a.filename}</strong>: {a.result.inserted} new, {a.result.conflicted} conflicts
              </>
            )}
            {a.status === 'failed' && (
              <>
                upload of <strong>{a.filename}</strong> failed
              </>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
