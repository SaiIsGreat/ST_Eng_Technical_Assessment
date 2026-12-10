import { describe, expect, it } from 'vitest';
import { activityReducer } from '../hooks/useUploadActivity';
import { displayText, plural } from './format';
import { validateDraft } from './validate';
import { MAX_DIFF_TOKENS, wordDiff } from './wordDiff';

describe('wordDiff', () => {
  it('marks a replaced word', () => {
    expect(wordDiff('the quick fox', 'the slow fox')).toEqual([
      { text: 'the ', kind: 'same' },
      { text: 'quick', kind: 'removed' },
      { text: 'slow', kind: 'added' },
      { text: ' fox', kind: 'same' },
    ]);
  });

  it('handles added and removed words at the ends', () => {
    expect(wordDiff('a b', 'a b c')).toEqual([
      { text: 'a b', kind: 'same' },
      { text: ' c', kind: 'added' },
    ]);
    expect(wordDiff('x a', 'a')).toEqual([
      { text: 'x ', kind: 'removed' },
      { text: 'a', kind: 'same' },
    ]);
  });

  it('rebuilds both texts exactly', () => {
    const before = 'line one\nline  two three';
    const after = 'line one\nline 2 three four';
    const parts = wordDiff(before, after)!;
    expect(parts.filter((p) => p.kind !== 'added').map((p) => p.text).join('')).toBe(before);
    expect(parts.filter((p) => p.kind !== 'removed').map((p) => p.text).join('')).toBe(after);
  });

  it('handles empty strings', () => {
    expect(wordDiff('', '')).toEqual([]);
    expect(wordDiff('', 'new')).toEqual([{ text: 'new', kind: 'added' }]);
  });

  it('gives up on very long texts', () => {
    const long = Array.from({ length: MAX_DIFF_TOKENS }, () => 'w').join(' ');
    expect(wordDiff(long, 'short')).toBeNull();
  });
});

describe('validateDraft', () => {
  const good = { postId: '3', name: ' Bob ', email: 'bob@x.io', body: 'hi' };

  it('converts and trims a valid draft', () => {
    expect(validateDraft(good)).toEqual({
      ok: true,
      value: { postId: 3, name: 'Bob', email: 'bob@x.io', body: 'hi' },
    });
  });

  it.each([
    [{ postId: '0' }, 'postId'],
    [{ postId: '1.5' }, 'postId'],
    [{ postId: '' }, 'postId'],
    [{ name: '   ' }, 'name'],
    [{ email: 'nope' }, 'email'],
    [{ body: '' }, 'body'],
    [{ name: 'a'.repeat(256) }, 'name'],
  ])('rejects %j', (override, field) => {
    const r = validateDraft({ ...good, ...override });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(Object.keys(r.errors)).toEqual([field]);
  });

  it('reports a missing email as required, not invalid', () => {
    const r = validateDraft({ ...good, email: '' });
    expect(!r.ok && r.errors.email).toBe('Required');
  });
});

describe('format', () => {
  it('turns literal \\n into line breaks for display', () => {
    expect(displayText('a\\nb\\nc')).toBe('a\nb\nc');
  });

  it('pluralizes', () => {
    expect(plural(1, 'row')).toBe('1 row');
    expect(plural(2, 'row')).toBe('2 rows');
    expect(plural(1500, 'match', 'matches')).toBe('1,500 matches');
  });
});

describe('activityReducer', () => {
  const started = { uploadId: 'u1', filename: 'a.csv', clientId: 'tab-b', total: 10, invalid: 2 };

  it('tracks an upload from start to completion', () => {
    let s = activityReducer({}, { type: 'started', e: started });
    expect(s.u1).toMatchObject({ status: 'processing', processed: 2, total: 10 });
    s = activityReducer(s, { type: 'progress', e: { uploadId: 'u1', clientId: 'tab-b', processed: 7, total: 10 } });
    expect(s.u1!.processed).toBe(7);
    s = activityReducer(s, {
      type: 'completed',
      e: { ...started, inserted: 5, unchanged: 1, conflicted: 2, alreadyPending: 0, warnings: [] },
    });
    expect(s.u1).toMatchObject({ status: 'completed', processed: 10, result: { conflicted: 2 } });
  });

  it('ignores progress for an upload it never saw start', () => {
    const s = activityReducer({}, { type: 'progress', e: { uploadId: 'x', clientId: 'c', processed: 1, total: 2 } });
    expect(s).toEqual({});
  });

  it('records a completion even without a start (joined late)', () => {
    const s = activityReducer({}, {
      type: 'completed',
      e: { ...started, inserted: 1, unchanged: 0, conflicted: 0, alreadyPending: 0, warnings: [] },
    });
    expect(s.u1!.status).toBe('completed');
  });

  it('marks a failure with its message', () => {
    let s = activityReducer({}, { type: 'started', e: started });
    s = activityReducer(s, { type: 'failed', e: { uploadId: 'u1', clientId: 'tab-b', message: 'db down' } });
    expect(s.u1).toMatchObject({ status: 'failed', message: 'db down' });
  });

  it('keeps only the most recent 20 uploads', () => {
    let s = {};
    for (let i = 0; i < 25; i++) s = activityReducer(s, { type: 'started', e: { ...started, uploadId: `u${i}` } });
    expect(Object.keys(s)).toHaveLength(20);
  });
});
