import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';

function renderApp() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
}

function mockFetch(status: number, body: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body), { status })),
  );
}

afterEach(() => vi.unstubAllGlobals());

describe('App health status', () => {
  it('shows a pending state first', () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
    renderApp();
    expect(screen.getByRole('status')).toHaveTextContent('Checking server');
  });

  it('shows up when server and db are healthy', async () => {
    mockFetch(200, { status: 'ok', db: 'up' });
    renderApp();
    expect(await screen.findByText('Server and database up')).toBeInTheDocument();
  });

  it('shows database down when the server responds with 503', async () => {
    mockFetch(503, { status: 'degraded', db: 'down' });
    renderApp();
    expect(await screen.findByText('Server up, database down')).toBeInTheDocument();
  });

  it('shows unreachable on other error statuses', async () => {
    mockFetch(502, null);
    renderApp();
    expect(await screen.findByText('Server unreachable')).toBeInTheDocument();
  });

  it('shows unreachable when fetch rejects', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('network'); }));
    renderApp();
    expect(await screen.findByText('Server unreachable')).toBeInTheDocument();
  });
});
