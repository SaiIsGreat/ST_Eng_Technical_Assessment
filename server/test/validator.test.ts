import { describe, expect, it } from 'vitest';
import {
  CsvFileError,
  DuplicateIdTracker,
  ErrorReport,
  LIMITS,
  validateHeader,
  validateRecord,
  validateRow,
} from '../src/services/validator.js';

const HEADER = ['postId', 'id', 'name', 'email', 'body'];
const good = { id: '1', postId: '1', name: 'Alice', email: 'alice@example.com', body: 'Hello' };

function errorsOf(input: Parameters<typeof validateRecord>[0]) {
  const r = validateRecord(input);
  if (r.ok) throw new Error('expected validation to fail');
  return r.errors;
}

function fileError(fn: () => unknown): CsvFileError {
  try {
    fn();
  } catch (e) {
    if (e instanceof CsvFileError) return e;
    throw e;
  }
  throw new Error('expected CsvFileError');
}

describe('validateHeader', () => {
  it('maps the standard header', () => {
    const h = validateHeader(HEADER);
    expect(h.indexes).toEqual({ postId: 0, id: 1, name: 2, email: 3, body: 4 });
    expect(h.columnCount).toBe(5);
    expect(h.warnings).toEqual([]);
  });

  it('accepts columns in any order', () => {
    const h = validateHeader(['body', 'email', 'name', 'id', 'postId']);
    expect(h.indexes).toEqual({ body: 0, email: 1, name: 2, id: 3, postId: 4 });
  });

  it('matches names ignoring case and surrounding whitespace', () => {
    const h = validateHeader([' POSTID', 'Id ', 'Name', 'EMAIL', 'body']);
    expect(h.indexes.postId).toBe(0);
    expect(h.indexes.id).toBe(1);
  });

  it('keeps the original header cells for errors.csv', () => {
    expect(validateHeader([' POSTID', 'id', 'name', 'email', 'body']).original[0]).toBe(' POSTID');
  });

  it('rejects a missing column and names it', () => {
    const e = fileError(() => validateHeader(['postId', 'id', 'name', 'body']));
    expect(e.code).toBe('missing_columns');
    expect(e.message).toContain('email');
    expect(e.line).toBe(1);
  });

  it('lists every missing column', () => {
    const e = fileError(() => validateHeader(['id']));
    expect(e.message).toContain('postId, name, email, body');
  });

  it('rejects an empty header row', () => {
    expect(fileError(() => validateHeader([''])).code).toBe('missing_columns');
  });

  it('rejects a repeated required column', () => {
    const e = fileError(() => validateHeader([...HEADER, 'ID']));
    expect(e.code).toBe('duplicate_columns');
    expect(e.message).toContain('id');
  });

  it('ignores extra columns with a warning', () => {
    const h = validateHeader([...HEADER, 'notes', '']);
    expect(h.columnCount).toBe(7);
    expect(h.warnings).toEqual(['Ignoring extra column(s): notes, (unnamed column 7)']);
  });
});

describe('validateRecord', () => {
  it('accepts a valid record and converts ids to numbers', () => {
    expect(validateRecord(good)).toEqual({
      ok: true,
      value: { id: 1, postId: 1, name: 'Alice', email: 'alice@example.com', body: 'Hello' },
    });
  });

  it('accepts numeric ids (inline edits send JSON)', () => {
    const r = validateRecord({ ...good, id: 7, postId: 3 });
    expect(r.ok && r.value.id).toBe(7);
  });

  it('trims surrounding whitespace on every field', () => {
    const r = validateRecord({
      id: ' 12 ',
      postId: '\t3',
      name: '  Bob ',
      email: ' bob@x.io ',
      body: ' hi \n',
    });
    expect(r).toEqual({
      ok: true,
      value: { id: 12, postId: 3, name: 'Bob', email: 'bob@x.io', body: 'hi' },
    });
  });

  it('keeps email case exactly (no normalization)', () => {
    const r = validateRecord({ ...good, email: 'Eliseo@Gardner.BIZ' });
    expect(r.ok && r.value.email).toBe('Eliseo@Gardner.BIZ');
  });

  it('keeps literal \\n sequences in body', () => {
    const r = validateRecord({ ...good, body: 'line one\\nline two' });
    expect(r.ok && r.value.body).toBe('line one\\nline two');
  });

  it('treats leading zeros as the same number', () => {
    const r = validateRecord({ ...good, id: '007' });
    expect(r.ok && r.value.id).toBe(7);
  });

  it('accepts the largest Postgres INTEGER', () => {
    expect(validateRecord({ ...good, id: String(LIMITS.maxInt) }).ok).toBe(true);
  });

  it.each([
    ['0', 'out_of_range'],
    ['2147483648', 'out_of_range'],
    ['-1', 'not_integer'],
    ['1.5', 'not_integer'],
    ['abc', 'not_integer'],
    ['1e3', 'not_integer'],
    ['+5', 'not_integer'],
    ['0x10', 'not_integer'],
    ['1 2', 'not_integer'],
    ['', 'required'],
    ['   ', 'required'],
  ])('rejects id %j with %s', (id, code) => {
    expect(errorsOf({ ...good, id })).toEqual([expect.objectContaining({ field: 'id', code })]);
  });

  it.each([
    [1.5, 'not_integer'],
    [0, 'out_of_range'],
    [-3, 'out_of_range'],
    [Number.NaN, 'not_integer'],
    [null, 'required'],
    [undefined, 'required'],
    [true, 'required'],
  ])('rejects non-string postId %j with %s', (postId, code) => {
    expect(errorsOf({ ...good, postId })).toEqual([
      expect.objectContaining({ field: 'postId', code }),
    ]);
  });

  it.each(['name', 'email', 'body'] as const)('requires %s', (field) => {
    expect(errorsOf({ ...good, [field]: '  ' })).toEqual([
      expect.objectContaining({ field, code: 'required' }),
    ]);
    expect(errorsOf({ ...good, [field]: undefined })).toEqual([
      expect.objectContaining({ field, code: 'required' }),
    ]);
  });

  it.each([
    ['name', LIMITS.name],
    ['body', LIMITS.body],
  ] as const)('enforces the %s length limit at the boundary', (field, max) => {
    expect(validateRecord({ ...good, [field]: 'a'.repeat(max) }).ok).toBe(true);
    expect(errorsOf({ ...good, [field]: 'a'.repeat(max + 1) })).toEqual([
      expect.objectContaining({ field, code: 'too_long' }),
    ]);
  });

  it('enforces the email length limit at the boundary', () => {
    const at = (len: number) => `${'a'.repeat(len - '@x.io'.length)}@x.io`;
    expect(validateRecord({ ...good, email: at(LIMITS.email) }).ok).toBe(true);
    expect(errorsOf({ ...good, email: at(LIMITS.email + 1) })[0]!.code).toBe('too_long');
  });

  it('measures length after trimming', () => {
    expect(validateRecord({ ...good, name: ` ${'a'.repeat(LIMITS.name)} ` }).ok).toBe(true);
  });

  it.each(['a@b.co', 'Eliseo@gardner.biz', 'first.last+tag@sub.domain.org', 'Jayne_Kuhic@sydney.com'])(
    'accepts email %s',
    (email) => {
      expect(validateRecord({ ...good, email }).ok).toBe(true);
    },
  );

  it.each(['no-at-sign', 'a@b', '@b.com', 'a@.com', 'a b@c.com', 'a@b c.com', 'a@@b.com'])(
    'rejects email %s',
    (email) => {
      expect(errorsOf({ ...good, email })).toEqual([
        expect.objectContaining({ field: 'email', code: 'invalid_email' }),
      ]);
    },
  );

  it.each(['caf�', 'bin\u0000ary'])('rejects invalid characters in %j', (name) => {
    expect(errorsOf({ ...good, name })).toEqual([
      expect.objectContaining({ field: 'name', code: 'invalid_encoding' }),
    ]);
  });

  it('accepts non-ASCII text', () => {
    expect(validateRecord({ ...good, name: 'Zoë 日本語 😀' }).ok).toBe(true);
  });

  it('reports every bad field at once', () => {
    const errors = errorsOf({ id: 'x', postId: '0', name: '', email: 'bad', body: '' });
    expect(errors.map((e) => `${e.field}:${e.code}`)).toEqual([
      'id:not_integer',
      'postId:out_of_range',
      'name:required',
      'email:invalid_email',
      'body:required',
    ]);
  });
});

describe('validateRow', () => {
  const header = validateHeader(HEADER);

  it('maps cells by header position', () => {
    const r = validateRow(['2', '9', 'n', 'e@x.io', 'b'], header);
    expect(r).toEqual({ ok: true, value: { postId: 2, id: 9, name: 'n', email: 'e@x.io', body: 'b' } });
  });

  it('follows a reordered header', () => {
    const h = validateHeader(['id', 'body', 'email', 'name', 'postId']);
    const r = validateRow(['9', 'b', 'e@x.io', 'n', '2'], h);
    expect(r.ok && r.value).toEqual({ id: 9, postId: 2, name: 'n', email: 'e@x.io', body: 'b' });
  });

  it('ignores the values of extra columns', () => {
    const h = validateHeader([...HEADER, 'notes']);
    expect(validateRow(['1', '1', 'n', 'e@x.io', 'b', 'anything'], h).ok).toBe(true);
  });

  it.each([
    [['1', '1', 'n', 'e@x.io'], 4],
    [['1', '1', 'n', 'e@x.io', 'b', 'extra'], 6],
    [[''], 1],
  ])('rejects a row with the wrong number of cells (%j)', (cells, found) => {
    const r = validateRow(cells, header);
    expect(r).toEqual({
      ok: false,
      errors: [{ code: 'column_count', message: `Expected 5 columns, found ${found}` }],
    });
  });
});

describe('DuplicateIdTracker', () => {
  it('allows the first occurrence and flags later ones with the first line', () => {
    const t = new DuplicateIdTracker();
    expect(t.check(5, 2)).toBeNull();
    expect(t.check(6, 3)).toBeNull();
    expect(t.check(5, 9)).toEqual({
      field: 'id',
      code: 'duplicate_id',
      message: 'id 5 already appears on line 2 of this file',
    });
    expect(t.check(5, 12)?.message).toContain('line 2');
  });
});

describe('ErrorReport', () => {
  it('counts rows and errors by type', () => {
    const r = new ErrorReport();
    r.addRow(2, [
      { field: 'id', code: 'not_integer', message: 'a' },
      { field: 'email', code: 'invalid_email', message: 'b' },
    ]);
    r.addRow(3, [{ field: 'email', code: 'invalid_email', message: 'c' }]);
    expect(r.toJSON()).toEqual({
      invalidRows: 2,
      countsByCode: { not_integer: 1, invalid_email: 2 },
      details: [
        { line: 2, field: 'id', code: 'not_integer', message: 'a' },
        { line: 2, field: 'email', code: 'invalid_email', message: 'b' },
        { line: 3, field: 'email', code: 'invalid_email', message: 'c' },
      ],
      truncated: false,
    });
  });

  it('caps details but keeps exact counts', () => {
    const r = new ErrorReport(3);
    for (let line = 2; line < 12; line++) {
      r.addRow(line, [{ code: 'column_count', message: 'x' }]);
    }
    const json = r.toJSON();
    expect(json.invalidRows).toBe(10);
    expect(json.countsByCode).toEqual({ column_count: 10 });
    expect(json.details.map((d) => d.line)).toEqual([2, 3, 4]);
    expect(json.truncated).toBe(true);
  });

  it('is not truncated at exactly the cap', () => {
    const r = new ErrorReport(2);
    r.addRow(2, [{ code: 'required', message: 'x' }]);
    r.addRow(3, [{ code: 'required', message: 'x' }]);
    expect(r.toJSON().truncated).toBe(false);
  });
});
