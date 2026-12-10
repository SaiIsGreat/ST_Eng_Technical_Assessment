import type { RecordInput } from './validator.js';

/** Fields a user can see change. `id` is the identity, so it never differs. */
export const DIFF_FIELDS = ['postId', 'name', 'email', 'body'] as const;
export type DiffField = (typeof DIFF_FIELDS)[number];

export type RecordFields = Pick<RecordInput, DiffField>;

/**
 * Names of the fields that differ, in display order. Comparison is exact:
 * values are already trimmed by the validator, and case is significant
 * (DESIGN.md §6, "Email case").
 */
export function changedFields(current: RecordFields, incoming: RecordFields): DiffField[] {
  return DIFF_FIELDS.filter((f) => current[f] !== incoming[f]);
}

export function isSameRecord(current: RecordFields, incoming: RecordFields): boolean {
  return changedFields(current, incoming).length === 0;
}

/** The shape stored in conflicts.incoming. */
export function toFields(r: RecordFields): RecordFields {
  return { postId: r.postId, name: r.name, email: r.email, body: r.body };
}
