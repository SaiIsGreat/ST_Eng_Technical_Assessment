import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { vi } from 'vitest';
import type { ConflictView, RecordView } from '../api/types';
import { ToastProvider } from '../components/Toasts';

/** Renders inside the app's providers; `rerender` keeps the same providers. */
export function renderWithProviders(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrap = (node: ReactElement) => (
    <QueryClientProvider client={client}>
      <ToastProvider>{node}</ToastProvider>
    </QueryClientProvider>
  );
  const result = render(wrap(ui));
  return { ...result, client, rerender: (node: ReactElement) => result.rerender(wrap(node)) };
}

export interface FetchCall {
  method: string;
  url: string;
  body: unknown;
  headers: Record<string, string>;
}

type Route = (call: FetchCall) => { status?: number; body: unknown } | undefined;

/** Stubs fetch with a router; records every call. Unrouted calls fail the test. */
export function mockFetch(route: Route) {
  const calls: FetchCall[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit = {}) => {
      const call: FetchCall = {
        method: init.method ?? 'GET',
        url: input,
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
        headers: (init.headers ?? {}) as Record<string, string>,
      };
      calls.push(call);
      if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const res = route(call);
      if (!res) throw new Error(`Unexpected fetch: ${call.method} ${call.url}`);
      return new Response(JSON.stringify(res.body), { status: res.status ?? 200 });
    }),
  );
  return calls;
}

export function makeRecord(id: number, overrides: Partial<RecordView> = {}): RecordView {
  return {
    id,
    postId: 1,
    name: `name ${id}`,
    email: `user${id}@example.com`,
    body: `body ${id}`,
    version: 1,
    updatedAt: '2026-12-10T00:00:00Z',
    updatedBy: 'tab-a',
    hasPendingConflict: false,
    ...overrides,
  };
}

export function makeConflict(overrides: Partial<ConflictView> = {}): ConflictView {
  return {
    id: 7,
    recordId: 1,
    uploadId: '11111111-1111-1111-1111-111111111111',
    filename: 'edits.csv',
    uploadedBy: 'tab-b',
    status: 'pending',
    current: { postId: 1, name: 'old name', email: 'a@x.io', body: 'the quick brown fox' },
    currentVersion: 1,
    incoming: { postId: 1, name: 'new name', email: 'a@x.io', body: 'the slow brown fox' },
    baseVersion: 1,
    changedFields: ['name', 'body'],
    resolvedBy: null,
    resolvedAt: null,
    createdAt: '2026-12-10T00:00:00Z',
    ...overrides,
  };
}

export function page<T>(items: T[], total = items.length, pageNo = 1, pageSize = 20) {
  return { items, total, page: pageNo, pageSize, totalPages: Math.ceil(total / pageSize) };
}
