import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import type { UploadAccepted, UploadDetail } from '../api/types';
import type { ActivityMap } from '../hooks/useUploadActivity';
import { mockFetch, renderWithProviders } from '../test/utils';
import { UploadPanel } from './UploadPanel';

afterEach(() => vi.unstubAllGlobals());

const csv = (name = 'data.csv', size = 10) => new File(['x'.repeat(size)], name, { type: 'text/csv' });
const pick = (file: File) => fireEvent.change(screen.getByTestId('file-input'), { target: { files: [file] } });

const accepted: UploadAccepted = { uploadId: 'u1', total: 10, invalid: 0, warnings: [] };
const detail = (overrides: Partial<UploadDetail> = {}): UploadDetail => ({
  id: 'u1',
  filename: 'data.csv',
  clientId: 'tab-a',
  status: 'completed',
  total: 10,
  inserted: 7,
  unchanged: 1,
  conflicted: 2,
  alreadyPending: 0,
  invalid: 0,
  pendingConflicts: 2,
  errors: {},
  failureMessage: null,
  createdAt: '',
  ...overrides,
});

function renderPanel(upload: (f: File, p: (n: number) => void) => Promise<UploadAccepted>, activity: ActivityMap = {}) {
  const onReview = vi.fn();
  const utils = renderWithProviders(<UploadPanel activity={activity} onReviewConflicts={onReview} upload={upload} />);
  return { ...utils, onReview };
}

describe('UploadPanel', () => {
  it('rejects a non-CSV file before uploading', () => {
    const upload = vi.fn();
    renderPanel(upload);
    pick(csv('notes.txt'));
    expect(screen.getByRole('alert')).toHaveTextContent('Only .csv files are accepted');
    expect(upload).not.toHaveBeenCalled();
  });

  it('rejects a file over 10 MB before uploading', () => {
    const upload = vi.fn();
    renderPanel(upload);
    pick(csv('big.csv', 10 * 1024 * 1024 + 1));
    expect(screen.getByRole('alert')).toHaveTextContent('10 MB or smaller');
    expect(upload).not.toHaveBeenCalled();
  });

  it('shows transfer progress while sending', async () => {
    let report!: (n: number) => void;
    renderPanel((_f, onProgress) => {
      report = onProgress;
      return new Promise(() => {});
    });
    pick(csv());
    act(() => report(0.42));
    expect(screen.getByRole('progressbar', { name: 'Uploading data.csv' })).toHaveAttribute('aria-valuenow', '42');
  });

  it('shows a file-level rejection from the server, with the line', async () => {
    renderPanel(async () => {
      throw new ApiError(400, { error: 'malformed_csv', message: 'Malformed CSV near line 3: Invalid Closing Quote', line: 3 });
    });
    pick(csv());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('data.csv was not imported');
    expect(alert).toHaveTextContent('Invalid Closing Quote');
    expect(alert).toHaveTextContent('Nothing from this file was saved');
  });

  it('shows import progress from SSE, then the summary', async () => {
    mockFetch(() => ({ body: detail({ status: 'processing', inserted: 0, unchanged: 0, conflicted: 0 }) }));
    const { rerender, onReview } = renderPanel(async () => accepted);
    pick(csv());
    expect(await screen.findByRole('progressbar', { name: 'Importing data.csv' })).toBeInTheDocument();

    const live: ActivityMap = {
      u1: { uploadId: 'u1', filename: 'data.csv', clientId: 'tab-a', total: 10, processed: 5, status: 'processing', at: 0 },
    };
    rerender(<UploadPanel activity={live} onReviewConflicts={onReview} upload={async () => accepted} />);
    expect(screen.getByRole('progressbar', { name: 'Importing data.csv' })).toHaveAttribute('aria-valuenow', '50');

    const done: ActivityMap = {
      u1: {
        ...live.u1!,
        status: 'completed',
        processed: 10,
        result: { ...accepted, filename: 'data.csv', clientId: 'tab-a', inserted: 7, unchanged: 1, conflicted: 2, alreadyPending: 0 },
      },
    };
    rerender(<UploadPanel activity={done} onReviewConflicts={onReview} upload={async () => accepted} />);
    expect(screen.getByText('7 new records')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Review 2 conflicts' }));
    expect(onReview).toHaveBeenCalled();
  });

  it('completes from polling when no SSE events arrive', async () => {
    mockFetch(() => ({ body: detail() }));
    renderPanel(async () => accepted);
    pick(csv());
    expect(await screen.findByText('7 new records')).toBeInTheDocument();
    expect(screen.getByText('2 conflicts · 2 to review')).toBeInTheDocument();
  });

  it('counts down as conflicts are resolved, then drops the review button', async () => {
    let pendingConflicts = 2;
    mockFetch(() => ({ body: detail({ pendingConflicts }) }));
    const { client } = renderPanel(async () => accepted);
    pick(csv());
    expect(await screen.findByRole('button', { name: 'Review 2 conflicts' })).toBeInTheDocument();

    // What App does on conflict:resolved / conflict:bulk-resolved, from any tab.
    pendingConflicts = 1;
    await act(() => client.invalidateQueries({ queryKey: ['upload'] }));
    expect(await screen.findByRole('button', { name: 'Review 1 conflict' })).toBeInTheDocument();
    expect(screen.getByText('2 conflicts · 1 to review')).toBeInTheDocument();

    pendingConflicts = 0;
    await act(() => client.invalidateQueries({ queryKey: ['upload'] }));
    expect(await screen.findByText('2 conflicts · all resolved')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Review/ })).not.toBeInTheDocument();
  });

  it('explains skipped rows and links to the rejected-rows file', async () => {
    mockFetch(() => ({
      body: detail({
        invalid: 2,
        errors: {
          countsByCode: { invalid_email: 2 },
          details: [
            { line: 3, field: 'email', code: 'invalid_email', message: '"x" is not a valid email' },
            { line: 5, field: 'email', code: 'invalid_email', message: '"y" is not a valid email' },
          ],
        },
      }),
    }));
    renderPanel(async () => ({ ...accepted, invalid: 2, warnings: [] }));
    pick(csv());
    expect(await screen.findByText('2 invalid rows')).toBeInTheDocument();
    expect(screen.getByText('2 × invalid email')).toBeInTheDocument();
    expect(screen.getByText('"x" is not a valid email')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Download rejected rows (.csv)' })).toHaveAttribute(
      'href',
      '/api/uploads/u1/errors.csv',
    );
  });

  it('lets the user dismiss the rejected rows notice, and bring it back', async () => {
    mockFetch(() => ({
      body: detail({ invalid: 2, errors: { countsByCode: { invalid_email: 2 }, details: [] } }),
    }));
    renderPanel(async () => ({ ...accepted, invalid: 2, warnings: [] }));
    pick(csv());
    const section = await screen.findByRole('region', { name: 'Rejected rows' });
    expect(section).toHaveTextContent('Why 2 rows were skipped');

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('region', { name: 'Rejected rows' })).not.toBeInTheDocument();
    expect(screen.getByText(/2 skipped rows hidden/)).toBeInTheDocument();
    // The summary still records what happened.
    expect(screen.getByText('2 invalid rows')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show' }));
    expect(screen.getByRole('region', { name: 'Rejected rows' })).toBeInTheDocument();
  });

  it('shows server warnings', async () => {
    mockFetch(() => ({ body: detail() }));
    renderPanel(async () => ({ ...accepted, warnings: ['Ignoring extra column(s): notes'] }));
    pick(csv());
    expect(await screen.findByText('Ignoring extra column(s): notes')).toBeInTheDocument();
  });

  it('reports a failed import', async () => {
    mockFetch(() => ({ body: detail({ status: 'failed', failureMessage: 'database unavailable' }) }));
    renderPanel(async () => accepted);
    pick(csv());
    expect(await screen.findByRole('alert')).toHaveTextContent('database unavailable');
  });
});
