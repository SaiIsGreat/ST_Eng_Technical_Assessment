import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeRecord, mockFetch, page, renderWithProviders } from '../test/utils';
import { RecordsTable, SEARCH_DEBOUNCE_MS } from './RecordsTable';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup(total = 45) {
  const calls = mockFetch((c) => {
    const url = new URL(c.url, 'http://x');
    const p = Number(url.searchParams.get('page'));
    const size = Number(url.searchParams.get('pageSize'));
    const q = url.searchParams.get('q');
    const ids = q ? [1] : Array.from({ length: Math.min(size, total - (p - 1) * size) }, (_, i) => (p - 1) * size + i + 1);
    return { body: page(ids.map((id) => makeRecord(id)), q ? 1 : total, p, size) };
  });
  renderWithProviders(<RecordsTable recentlyChanged={new Set()} onShowConflicts={() => {}} />);
  return calls;
}

describe('RecordsTable', () => {
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));

  it('loads the first page from the server', async () => {
    const calls = setup();
    expect(await screen.findByText('name 1')).toBeInTheDocument();
    expect(calls[0]!.url).toBe('/api/records?page=1&pageSize=20');
    expect(screen.getByText('Page 1 of 3')).toBeInTheDocument();
    expect(screen.getByText('45 records')).toBeInTheDocument();
  });

  it('debounces typing into a single search request', async () => {
    const calls = setup();
    await screen.findByText('name 1');
    const input = screen.getByLabelText('Search records');
    for (const text of ['g', 'ga', 'gar', 'gard']) fireEvent.change(input, { target: { value: text } });
    await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS + 50));
    await screen.findByText('1 match');
    const searches = calls.filter((c) => c.url.includes('q='));
    expect(searches.map((c) => c.url)).toEqual(['/api/records?page=1&pageSize=20&q=gard']);
  });

  it('goes back to page 1 for a new search, with exactly one request', async () => {
    const calls = setup();
    await screen.findByText('name 1');
    fireEvent.click(screen.getByRole('button', { name: 'Next ›' }));
    await screen.findByText('name 21');
    fireEvent.change(screen.getByLabelText('Search records'), { target: { value: 'x' } });
    await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS + 50));
    await screen.findByText('1 match');
    expect(calls.filter((c) => c.url.includes('q=')).map((c) => c.url)).toEqual([
      '/api/records?page=1&pageSize=20&q=x',
    ]);
  });

  it('pages forward and back', async () => {
    setup();
    await screen.findByText('name 1');
    fireEvent.click(screen.getByRole('button', { name: 'Last »' }));
    expect(await screen.findByText('name 45')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next ›' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '‹ Prev' }));
    expect(await screen.findByText('name 21')).toBeInTheDocument();
  });

  it('changes page size', async () => {
    const calls = setup();
    await screen.findByText('name 1');
    fireEvent.change(screen.getByLabelText('Per page'), { target: { value: '50' } });
    await waitFor(() => expect(calls.at(-1)!.url).toBe('/api/records?page=1&pageSize=50'));
  });

  it('shows an empty state with no records', async () => {
    setup(0);
    expect(await screen.findByText(/No records yet/)).toBeInTheDocument();
  });

  it('shows an error when loading fails', async () => {
    mockFetch(() => ({ status: 500, body: { error: 'internal', message: 'Something went wrong' } }));
    renderWithProviders(<RecordsTable recentlyChanged={new Set()} onShowConflicts={() => {}} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load records');
  });

  it('displays literal \\n in bodies as line breaks', async () => {
    mockFetch(() => ({ body: page([makeRecord(1, { body: 'one\\ntwo' })]) }));
    renderWithProviders(<RecordsTable recentlyChanged={new Set()} onShowConflicts={() => {}} />);
    const cell = await screen.findByText(/one/);
    expect(cell.textContent).toBe('one\ntwo');
  });
});
