import { fireEvent, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConflictView } from '../api/types';
import { makeConflict, mockFetch, renderWithProviders } from '../test/utils';
import { DiffCard } from './DiffCard';

afterEach(() => vi.unstubAllGlobals());

function renderCard(conflict: ConflictView) {
  const utils = renderWithProviders(<DiffCard conflict={conflict} />);
  return { ...utils, rerenderCard: (c: ConflictView) => utils.rerender(<DiffCard conflict={c} />) };
}

describe('DiffCard', () => {
  it('shows only the changed fields, with stored and uploaded values', () => {
    mockFetch(() => ({ body: {} }));
    renderCard(makeConflict());
    const rows = within(screen.getByRole('table')).getAllByRole('row').slice(1);
    expect(rows.map((r) => r.querySelector('th')!.textContent)).toEqual(['Name (changed)', 'Body (changed)']);
    expect(rows[0]).toHaveTextContent('old name');
    expect(rows[0]).toHaveTextContent('new name');
    expect(screen.getByRole('button', { name: 'Show 2 unchanged fields' })).toBeInTheDocument();
  });

  it('highlights the changed words in the body', () => {
    mockFetch(() => ({ body: {} }));
    const { container } = renderCard(makeConflict());
    expect([...container.querySelectorAll('del')].map((e) => e.textContent)).toEqual(['quick']);
    expect([...container.querySelectorAll('ins')].map((e) => e.textContent)).toEqual(['slow']);
  });

  it('can reveal unchanged fields', () => {
    mockFetch(() => ({ body: {} }));
    renderCard(makeConflict());
    fireEvent.click(screen.getByRole('button', { name: 'Show 2 unchanged fields' }));
    expect(within(screen.getByRole('table')).getAllByRole('row')).toHaveLength(5);
  });

  it('takes the uploaded values, sending the version on screen', async () => {
    const calls = mockFetch(() => ({ body: { result: 'resolved', conflict: makeConflict({ status: 'took_incoming' }) } }));
    renderCard(makeConflict({ currentVersion: 4 }));
    fireEvent.click(screen.getByRole('button', { name: 'Take uploaded' }));
    expect(await screen.findByText('Record 1: took the uploaded values')).toBeInTheDocument();
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: '/api/conflicts/7/resolve',
      body: { choice: 'incoming', expectedVersion: 4 },
    });
  });

  it('keeps the stored values', async () => {
    const calls = mockFetch(() => ({ body: { result: 'resolved', conflict: makeConflict({ status: 'kept_current' }) } }));
    renderCard(makeConflict());
    fireEvent.click(screen.getByRole('button', { name: 'Keep stored' }));
    expect(await screen.findByText('Record 1: kept the stored values')).toBeInTheDocument();
    expect(calls[0]!.body).toMatchObject({ choice: 'current' });
  });

  it('tells the user when another session resolved it first', async () => {
    mockFetch(() => ({
      status: 409,
      body: { error: 'already_resolved', message: 'Already resolved by tab-b', conflict: makeConflict() },
    }));
    renderCard(makeConflict());
    fireEvent.click(screen.getByRole('button', { name: 'Take uploaded' }));
    expect(await screen.findByText('Record 1: Already resolved by tab-b')).toBeInTheDocument();
  });

  it('asks the user to review again when the record changed (stale)', async () => {
    mockFetch(() => ({
      status: 409,
      body: { error: 'stale', message: 'changed', conflict: makeConflict({ currentVersion: 2 }) },
    }));
    renderCard(makeConflict());
    fireEvent.click(screen.getByRole('button', { name: 'Take uploaded' }));
    expect(await screen.findByRole('status')).toHaveTextContent('This record changed since you looked');
  });

  it('flags a live update to the stored record', () => {
    mockFetch(() => ({ body: {} }));
    const { rerenderCard } = renderCard(makeConflict());
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    rerenderCard(makeConflict({ currentVersion: 2, current: { ...makeConflict().current, name: 'edited elsewhere' } }));
    expect(screen.getByRole('status')).toHaveTextContent('The stored record just changed');
    expect(screen.getByText('Stored (v2)')).toBeInTheDocument();
  });
});
