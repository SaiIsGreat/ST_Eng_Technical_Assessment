import type { DiffField, RecordFields } from '../api/types';

/** Draft values while editing a row: inputs are strings. */
export interface Draft {
  postId: string;
  name: string;
  email: string;
  body: string;
}

export const LIMITS = { name: 255, email: 255, body: 10_000 } as const;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function toDraft(r: RecordFields): Draft {
  return { postId: String(r.postId), name: r.name, email: r.email, body: r.body };
}

/**
 * Mirrors the server's rules for instant feedback. The server stays the
 * authority: anything it rejects is shown from its 400 response.
 */
export function validateDraft(
  d: Draft,
): { ok: true; value: RecordFields } | { ok: false; errors: Partial<Record<DiffField, string>> } {
  const errors: Partial<Record<DiffField, string>> = {};
  const postId = d.postId.trim();
  if (!/^\d+$/.test(postId) || Number(postId) < 1 || Number(postId) > 2_147_483_647) {
    errors.postId = 'Must be a positive whole number';
  }
  for (const f of ['name', 'email', 'body'] as const) {
    const v = d[f].trim();
    if (!v) errors[f] = 'Required';
    else if (v.length > LIMITS[f]) errors[f] = `At most ${LIMITS[f]} characters`;
  }
  if (!errors.email && !EMAIL_RE.test(d.email.trim())) errors.email = 'Not a valid email';

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      postId: Number(postId),
      name: d.name.trim(),
      email: d.email.trim(),
      body: d.body.trim(),
    },
  };
}
