import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RecordView } from '../api/types';
import { makeRecord, mockFetch, renderWithProviders } from '../test/utils';
import { EditableRow } from './EditableRow';

afterEach(() => vi.unstubAllGlobals());

function renderRow(record: RecordView) {
  const utils = renderWithProviders(
    <table>
      <tbody>
        <EditableRow record={record} />
      </tbody>
    </table>,
  );
  const rerenderRow = (r: RecordView) =>
    utils.rerender(
      <table>
        <tbody>
          <EditableRow record={r} />
        </tbody>
      </table>,
    );
  return { ...utils, rerenderRow };
}

const nameInput = () => screen.getByLabelText('Name') as HTMLInputElement;

describe('EditableRow', () => {
  it('saves an edit with the loaded version', async () => {
    const calls = mockFetch((c) =>
      c.method === 'PATCH' ? { body: { result: 'saved', record: makeRecord(1, { name: 'edited', version: 2 }) } } : { body: {} },
    );
    renderRow(makeRecord(1));
    fireEvent.click(screen.getByRole('button', { name: 'Edit record 1' }));
    fireEvent.change(nameInput(), { target: { value: 'edited' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Saved record 1')).toBeInTheDocument();
    const patch = calls.find((c) => c.method === 'PATCH')!;
    expect(patch.url).toBe('/api/records/1');
    expect(patch.body).toEqual({ postId: 1, name: 'edited', email: 'user1@example.com', body: 'body 1', version: 1 });
    expect(screen.queryByRole('form')).not.toBeInTheDocument();
  });

  it('shows field errors without calling the server', () => {
    const calls = mockFetch(() => ({ body: {} }));
    renderRow(makeRecord(1));
    fireEvent.click(screen.getByRole('button', { name: 'Edit record 1' }));
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'not-an-email' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByText('Not a valid email')).toBeInTheDocument();
    expect(calls).toEqual([]);
  });

  it('shows field errors the server reports', async () => {
    mockFetch(() => ({
      status: 400,
      body: { error: 'invalid_fields', errors: [{ field: 'name', code: 'too_long', message: 'name is too long' }] },
    }));
    renderRow(makeRecord(1));
    fireEvent.click(screen.getByRole('button', { name: 'Edit record 1' }));
    fireEvent.change(nameInput(), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('name is too long')).toBeInTheDocument();
  });

  it('on 409, shows their version and overwrites deliberately with the new version', async () => {
    const theirs = makeRecord(1, { name: 'their edit', version: 2, updatedBy: 'tab-b' });
    const calls = mockFetch((c) => {
      const body = c.body as { version: number };
      if (body.version === 1) return { status: 409, body: { error: 'stale', current: theirs } };
      return { body: { result: 'saved', record: makeRecord(1, { name: 'mine', version: 3 }) } };
    });
    renderRow(makeRecord(1));
    fireEvent.click(screen.getByRole('button', { name: 'Edit record 1' }));
    fireEvent.change(nameInput(), { target: { value: 'mine' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('tab-b saved this record after you opened it');
    expect(alert).toHaveTextContent('their edit');
    expect(nameInput().value).toBe('mine');

    fireEvent.click(screen.getByRole('button', { name: 'Overwrite with mine' }));
    await screen.findByText('Saved record 1');
    expect(calls.map((c) => (c.body as { version: number }).version)).toEqual([1, 2]);
  });

  it('on 409, discarding closes the editor without saving', async () => {
    const calls = mockFetch(() => ({
      status: 409,
      body: { error: 'stale', current: makeRecord(1, { name: 'their edit', version: 2 }) },
    }));
    renderRow(makeRecord(1));
    fireEvent.click(screen.getByRole('button', { name: 'Edit record 1' }));
    fireEvent.change(nameInput(), { target: { value: 'mine' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Discard mine' }));
    expect(screen.queryByLabelText('Name')).not.toBeInTheDocument();
    expect(calls).toHaveLength(1);
  });

  it('warns when another session saves while editing, keeping unsaved input', () => {
    mockFetch(() => ({ body: {} }));
    const { rerenderRow } = renderRow(makeRecord(1));
    fireEvent.click(screen.getByRole('button', { name: 'Edit record 1' }));
    fireEvent.change(nameInput(), { target: { value: 'my draft' } });

    // A live refetch brings in their newer version.
    rerenderRow(makeRecord(1, { name: 'their edit', version: 2, updatedBy: 'tab-b' }));
    expect(screen.getByRole('status')).toHaveTextContent('Changed by tab-b while you were editing');
    expect(nameInput().value).toBe('my draft');

    fireEvent.click(screen.getByRole('button', { name: 'Load their version (discard mine)' }));
    expect(nameInput().value).toBe('their edit');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('shows a conflict badge for records with a pending conflict', () => {
    mockFetch(() => ({ body: {} }));
    renderRow(makeRecord(1, { hasPendingConflict: true }));
    expect(screen.getByRole('button', { name: 'conflict' })).toBeInTheDocument();
  });

  it('cancel discards the draft', async () => {
    mockFetch(() => ({ body: {} }));
    renderRow(makeRecord(1));
    fireEvent.click(screen.getByRole('button', { name: 'Edit record 1' }));
    fireEvent.change(nameInput(), { target: { value: 'draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.getByText('name 1')).toBeInTheDocument());
  });
});
