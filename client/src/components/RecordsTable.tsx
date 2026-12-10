import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../api/client';
import { useDebouncedValue } from '../hooks/useDebouncedValue';
import { plural } from '../lib/format';
import { COLUMN_COUNT, EditableRow } from './EditableRow';

export const SEARCH_DEBOUNCE_MS = 300;
const PAGE_SIZES = [10, 20, 50, 100];

interface Props {
  /** Ids another session changed in the last few seconds. */
  recentlyChanged: ReadonlySet<number>;
  onShowConflicts: () => void;
}

/**
 * Paging and search happen on the server; this only ever holds one page.
 * Stays responsive while typing: input is debounced, the previous page stays
 * on screen while the next loads, and TanStack Query cancels stale requests
 * through the AbortSignal.
 */
export function RecordsTable({ recentlyChanged, onShowConflicts }: Props) {
  const [search, setSearch] = useState('');
  const [pageSize, setPageSize] = useState(20);
  const q = useDebouncedValue(search.trim(), SEARCH_DEBOUNCE_MS);

  // The page belongs to one search: a new search (or page size) starts at
  // page 1. Derived rather than reset in an effect, which would first fetch
  // the old page number for the new search.
  const pagingKey = `${q}|${pageSize}`;
  const [paging, setPaging] = useState({ key: pagingKey, page: 1 });
  const page = paging.key === pagingKey ? paging.page : 1;
  const setPage = (next: number | ((p: number) => number)) =>
    setPaging({ key: pagingKey, page: typeof next === 'function' ? next(page) : next });

  const records = useQuery({
    queryKey: ['records', { page, pageSize, q }],
    queryFn: ({ signal }) => api.records({ page, pageSize, q }, signal),
    placeholderData: keepPreviousData,
  });

  const data = records.data;
  const totalPages = data?.totalPages ?? 0;
  const searching = records.isFetching && (search.trim() !== q || records.isPlaceholderData);

  return (
    <section className="card records" aria-labelledby="records-heading">
      <div className="records-head">
        <h2 id="records-heading">Records</h2>
        <div className="search">
          <input
            type="search"
            placeholder="Search name, email, body or id…"
            aria-label="Search records"
            value={search}
            maxLength={200}
            onChange={(e) => setSearch(e.target.value)}
          />
          <span className="search-status muted small" aria-live="polite">
            {searching ? 'Searching…' : data ? plural(data.total, q ? 'match' : 'record', q ? 'matches' : 'records') : ''}
          </span>
        </div>
      </div>

      {records.isError && (
        <p className="notice notice-error" role="alert">
          Could not load records. {(records.error as Error).message}
        </p>
      )}

      <div className={`table-wrap${records.isPlaceholderData ? ' is-stale' : ''}`}>
        <table className="records-table">
          <thead>
            <tr>
              <th className="num">ID</th>
              <th className="num">Post</th>
              <th>Name</th>
              <th>Email</th>
              <th>Body</th>
              <th className="actions" aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {records.isPending && (
              <tr>
                <td colSpan={COLUMN_COUNT} className="empty">
                  Loading…
                </td>
              </tr>
            )}
            {data && data.items.length === 0 && (
              <tr>
                <td colSpan={COLUMN_COUNT} className="empty">
                  {q ? `No records match "${q}".` : 'No records yet. Upload a CSV to get started.'}
                </td>
              </tr>
            )}
            {data?.items.map((r) => (
              <EditableRow
                key={r.id}
                record={r}
                highlighted={recentlyChanged.has(r.id)}
                onShowConflicts={onShowConflicts}
              />
            ))}
          </tbody>
        </table>
      </div>

      <nav className="pager" aria-label="Pagination">
        <button type="button" className="btn btn-small" disabled={page <= 1} onClick={() => setPage(1)}>
          « First
        </button>
        <button type="button" className="btn btn-small" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
          ‹ Prev
        </button>
        <span className="small">
          Page {totalPages === 0 ? 0 : page} of {totalPages}
        </span>
        <button
          type="button"
          className="btn btn-small"
          disabled={page >= totalPages}
          onClick={() => setPage((p) => p + 1)}
        >
          Next ›
        </button>
        <button
          type="button"
          className="btn btn-small"
          disabled={page >= totalPages}
          onClick={() => setPage(totalPages)}
        >
          Last »
        </button>
        <label className="small">
          Per page{' '}
          <select value={pageSize} onChange={(e) => setPageSize(Number(e.target.value))}>
            {PAGE_SIZES.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
      </nav>
    </section>
  );
}
