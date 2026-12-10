import { describe, expect, it } from 'vitest';
import { changedFields, isSameRecord, toFields } from '../src/services/differ.js';

const base = { postId: 1, name: 'n', email: 'a@x.io', body: 'b' };

describe('changedFields', () => {
  it('returns nothing for identical records', () => {
    expect(changedFields(base, { ...base })).toEqual([]);
    expect(isSameRecord(base, { ...base })).toBe(true);
  });

  it('returns a single changed field', () => {
    expect(changedFields(base, { ...base, body: 'new' })).toEqual(['body']);
  });

  it('returns all changed fields in display order', () => {
    expect(changedFields(base, { postId: 2, name: 'm', email: 'b@x.io', body: 'c' })).toEqual([
      'postId',
      'name',
      'email',
      'body',
    ]);
  });

  it('treats a case-only email change as a change', () => {
    expect(changedFields(base, { ...base, email: 'A@x.io' })).toEqual(['email']);
  });

  it('compares postId as a number', () => {
    expect(changedFields(base, { ...base, postId: 10 })).toEqual(['postId']);
  });

  it('ignores extra properties such as id and version', () => {
    const current = { ...base, id: 1, version: 3 };
    const incoming = { ...base, id: 1, version: 1 };
    expect(isSameRecord(current, incoming)).toBe(true);
  });
});

describe('toFields', () => {
  it('keeps only the comparable fields', () => {
    expect(toFields({ ...base, id: 9 } as typeof base & { id: number })).toEqual(base);
  });
});
