import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, ApiError } from '../api/client';
import { DIFF_FIELDS, type DiffField, type RecordFields, type RecordView } from '../api/types';
import { displayText, FIELD_LABELS } from '../lib/format';
import { toDraft, validateDraft, type Draft } from '../lib/validate';
import { useToast } from './Toasts';

interface Props {
  record: RecordView;
  /** Changed by another session moments ago: briefly highlighted. */
  highlighted?: boolean;
  onShowConflicts?: () => void;
}

interface EditState {
  draft: Draft;
  /** The version the user loaded; sent with Save (DESIGN.md §5a). */
  baseVersion: number;
  fieldErrors: Partial<Record<DiffField, string>>;
  /** Set when Save got 409: the version someone else saved. */
  theirs: RecordView | null;
  saving: boolean;
}

export const COLUMN_COUNT = 6;

export function EditableRow({ record, highlighted, onShowConflicts }: Props) {
  const [edit, setEdit] = useState<EditState | null>(null);
  const queryClient = useQueryClient();
  const toast = useToast();

  function startEdit() {
    setEdit({ draft: toDraft(record), baseVersion: record.version, fieldErrors: {}, theirs: null, saving: false });
  }

  async function save(version: number) {
    if (!edit) return;
    const checked = validateDraft(edit.draft);
    if (!checked.ok) {
      setEdit({ ...edit, fieldErrors: checked.errors });
      return;
    }
    setEdit({ ...edit, saving: true, fieldErrors: {} });
    try {
      const res = await api.editRecord(record.id, checked.value, version);
      setEdit(null);
      toast.push(res.result === 'saved' ? `Saved record ${record.id}` : 'No changes to save', 'success');
      await queryClient.invalidateQueries({ queryKey: ['records'] });
      if (res.record.hasPendingConflict) await queryClient.invalidateQueries({ queryKey: ['conflicts'] });
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      if (err.status === 409 && err.body?.current) {
        setEdit((e) => e && { ...e, saving: false, theirs: err.body!.current! });
      } else if (err.status === 400 && err.body?.errors) {
        const fieldErrors: Partial<Record<DiffField, string>> = {};
        for (const fe of err.body.errors) if (fe.field && fe.field !== 'id') fieldErrors[fe.field] = fe.message;
        setEdit((e) => e && { ...e, saving: false, fieldErrors });
      } else {
        setEdit((e) => e && { ...e, saving: false });
        toast.push(err.status === 404 ? 'This record no longer exists' : (err.message ?? 'Save failed'), 'error');
      }
    }
  }

  if (!edit) {
    return (
      <tr className={highlighted ? 'row-flash' : undefined}>
        <td className="num">{record.id}</td>
        <td className="num">{record.postId}</td>
        <td>{record.name}</td>
        <td className="email">{record.email}</td>
        <td className="body-cell">
          <div className="clamp">{displayText(record.body)}</div>
        </td>
        <td className="actions">
          {record.hasPendingConflict && (
            <button type="button" className="badge badge-warn" onClick={onShowConflicts} title="An upload changed this record">
              conflict
            </button>
          )}
          <button type="button" className="btn btn-small" onClick={startEdit} aria-label={`Edit record ${record.id}`}>
            Edit
          </button>
        </td>
      </tr>
    );
  }

  // Someone saved this record while it was open here (seen via live refetch).
  const changedUnderneath = !edit.theirs && record.version !== edit.baseVersion;
  const set = (field: keyof Draft, value: string) =>
    setEdit({ ...edit, draft: { ...edit.draft, [field]: value } });

  return (
    <tr className="editing">
      <td colSpan={COLUMN_COUNT}>
        <form
          className="edit-form"
          aria-label={`Edit record ${record.id}`}
          onSubmit={(e) => {
            e.preventDefault();
            void save(edit.baseVersion);
          }}
        >
          <div className="edit-head">
            <strong>Record {record.id}</strong>
            <span className="muted small">editing version {edit.baseVersion}</span>
          </div>

          {changedUnderneath && (
            <div className="notice notice-warning" role="status">
              Changed by {record.updatedBy ?? 'another session'} while you were editing. Your unsaved changes are kept.
              <ChangedFields mine={edit.draft} theirs={record} />
              <div className="row-actions">
                <button type="button" className="btn btn-small" onClick={startEdit}>
                  Load their version (discard mine)
                </button>
              </div>
            </div>
          )}

          {edit.theirs && (
            <div className="notice notice-error" role="alert">
              <strong>{edit.theirs.updatedBy ?? 'Someone'} saved this record after you opened it.</strong>
              <ChangedFields mine={edit.draft} theirs={edit.theirs} />
              <div className="row-actions">
                <button
                  type="button"
                  className="btn btn-small btn-danger"
                  disabled={edit.saving}
                  onClick={() => void save(edit.theirs!.version)}
                >
                  Overwrite with mine
                </button>
                <button type="button" className="btn btn-small" onClick={() => setEdit(null)}>
                  Discard mine
                </button>
              </div>
            </div>
          )}

          <div className="edit-grid">
            <Field label="Post ID" error={edit.fieldErrors.postId}>
              <input inputMode="numeric" value={edit.draft.postId} onChange={(e) => set('postId', e.target.value)} />
            </Field>
            <Field label="Name" error={edit.fieldErrors.name}>
              <input value={edit.draft.name} onChange={(e) => set('name', e.target.value)} />
            </Field>
            <Field label="Email" error={edit.fieldErrors.email}>
              <input type="text" value={edit.draft.email} onChange={(e) => set('email', e.target.value)} />
            </Field>
            <Field label="Body" error={edit.fieldErrors.body} wide>
              <textarea rows={4} value={edit.draft.body} onChange={(e) => set('body', e.target.value)} />
            </Field>
          </div>
          <div className="row-actions">
            <button type="submit" className="btn btn-primary btn-small" disabled={edit.saving || !!edit.theirs}>
              {edit.saving ? 'Saving…' : 'Save'}
            </button>
            <button type="button" className="btn btn-small" onClick={() => setEdit(null)} disabled={edit.saving}>
              Cancel
            </button>
          </div>
        </form>
      </td>
    </tr>
  );
}

function Field({
  label,
  error,
  wide,
  children,
}: {
  label: string;
  error?: string;
  wide?: boolean;
  children: React.ReactElement;
}) {
  return (
    <label className={`field${wide ? ' field-wide' : ''}${error ? ' field-invalid' : ''}`}>
      <span>{label}</span>
      {children}
      {error && <span className="field-error">{error}</span>}
    </label>
  );
}

/** Fields where the user's draft and the other saved version differ. */
function ChangedFields({ mine, theirs }: { mine: Draft; theirs: RecordFields }) {
  const theirsDraft = toDraft(theirs);
  const differing = DIFF_FIELDS.filter((f) => mine[f].trim() !== theirsDraft[f]);
  if (differing.length === 0) return <p className="small">Their version matches yours.</p>;
  return (
    <table className="mini-diff small">
      <thead>
        <tr>
          <th />
          <th>Yours</th>
          <th>Theirs</th>
        </tr>
      </thead>
      <tbody>
        {differing.map((f) => (
          <tr key={f}>
            <th scope="row">{FIELD_LABELS[f]}</th>
            <td>{displayText(mine[f])}</td>
            <td>{displayText(theirsDraft[f])}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
