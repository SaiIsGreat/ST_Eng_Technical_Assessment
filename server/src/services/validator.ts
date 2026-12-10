/**
 * Pure validation for CSV uploads and inline edits (DESIGN.md §5a, §6).
 * No I/O: everything here is unit-testable with plain values.
 */

export const REQUIRED_COLUMNS = ['postId', 'id', 'name', 'email', 'body'] as const;
export type Column = (typeof REQUIRED_COLUMNS)[number];

export interface RecordInput {
  id: number;
  postId: number;
  name: string;
  email: string;
  body: string;
}

export const LIMITS = {
  name: 255,
  email: 255,
  body: 10_000,
  /** Postgres INTEGER max. */
  maxInt: 2_147_483_647,
} as const;

/** Errors limited to one row; that row is skipped and reported. */
export type RowErrorCode =
  | 'column_count'
  | 'required'
  | 'not_integer'
  | 'out_of_range'
  | 'too_long'
  | 'invalid_email'
  | 'invalid_encoding'
  | 'duplicate_id';

/** Errors that make the whole file unusable. Nothing is imported. */
export type FileErrorCode =
  | 'empty_file'
  | 'no_data_rows'
  | 'missing_columns'
  | 'duplicate_columns'
  | 'malformed_csv';

export interface FieldError {
  field?: Column;
  code: RowErrorCode;
  message: string;
}

export interface RowError extends FieldError {
  line: number;
}

export class CsvFileError extends Error {
  constructor(
    public readonly code: FileErrorCode,
    message: string,
    public readonly line?: number,
  ) {
    super(message);
    this.name = 'CsvFileError';
  }
}

// ---------------------------------------------------------------- header

export interface HeaderMap {
  /** Position of each required column in a data row. */
  indexes: Record<Column, number>;
  /** Number of cells every data row must have. */
  columnCount: number;
  /** The header cells as written in the file (used for errors.csv). */
  original: string[];
  warnings: string[];
}

/**
 * Columns may appear in any order. Names are matched after trimming and
 * ignoring case, so "PostId " still counts as postId. A missing or repeated
 * required column rejects the file: every row would be read wrongly.
 * Extra columns are ignored, with a warning.
 */
export function validateHeader(cells: string[]): HeaderMap {
  const byLower = new Map(REQUIRED_COLUMNS.map((c) => [c.toLowerCase(), c] as const));
  const indexes: Partial<Record<Column, number>> = {};
  const duplicates = new Set<Column>();
  const extras: string[] = [];

  cells.forEach((raw, i) => {
    const col = byLower.get(raw.trim().toLowerCase());
    if (!col) {
      extras.push(raw.trim() === '' ? `(unnamed column ${i + 1})` : raw.trim());
    } else if (indexes[col] !== undefined) {
      duplicates.add(col);
    } else {
      indexes[col] = i;
    }
  });

  if (duplicates.size > 0) {
    throw new CsvFileError(
      'duplicate_columns',
      `Header repeats column(s): ${[...duplicates].join(', ')}`,
      1,
    );
  }
  const missing = REQUIRED_COLUMNS.filter((c) => indexes[c] === undefined);
  if (missing.length > 0) {
    throw new CsvFileError(
      'missing_columns',
      `Header is missing required column(s): ${missing.join(', ')}. ` +
        `Expected: ${REQUIRED_COLUMNS.join(', ')}`,
      1,
    );
  }

  return {
    indexes: indexes as Record<Column, number>,
    columnCount: cells.length,
    original: cells,
    warnings: extras.length > 0 ? [`Ignoring extra column(s): ${extras.join(', ')}`] : [],
  };
}

// ---------------------------------------------------------------- fields

export type ValidationResult =
  | { ok: true; value: RecordInput }
  | { ok: false; errors: FieldError[] };

const INTEGER_RE = /^\d+$/;
// Deliberately simple: something@something.tld, no spaces. Full RFC 5322
// validation rejects real addresses as often as it catches typos.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// U+FFFD appears when bytes weren't valid UTF-8; NUL means a binary file.
const BAD_CHARS_RE = /[�\u0000]/;

function parseId(field: Column, value: unknown, errors: FieldError[]): number | undefined {
  let n: number;
  if (typeof value === 'number') {
    n = value;
    if (!Number.isInteger(n)) {
      errors.push({ field, code: 'not_integer', message: `${field} must be a whole number` });
      return undefined;
    }
  } else if (typeof value === 'string') {
    const s = value.trim();
    if (s === '') {
      errors.push({ field, code: 'required', message: `${field} is required` });
      return undefined;
    }
    if (!INTEGER_RE.test(s)) {
      errors.push({
        field,
        code: 'not_integer',
        message: `${field} must be a positive whole number, got "${s}"`,
      });
      return undefined;
    }
    n = Number(s);
  } else {
    errors.push({ field, code: 'required', message: `${field} is required` });
    return undefined;
  }
  if (n < 1 || n > LIMITS.maxInt) {
    errors.push({
      field,
      code: 'out_of_range',
      message: `${field} must be between 1 and ${LIMITS.maxInt}`,
    });
    return undefined;
  }
  return n;
}

function parseText(
  field: 'name' | 'email' | 'body',
  value: unknown,
  errors: FieldError[],
): string | undefined {
  if (typeof value !== 'string' || value.trim() === '') {
    errors.push({ field, code: 'required', message: `${field} is required` });
    return undefined;
  }
  const s = value.trim();
  if (BAD_CHARS_RE.test(s)) {
    errors.push({
      field,
      code: 'invalid_encoding',
      message: `${field} contains invalid characters (is the file UTF-8?)`,
    });
    return undefined;
  }
  if (s.length > LIMITS[field]) {
    errors.push({
      field,
      code: 'too_long',
      message: `${field} must be at most ${LIMITS[field]} characters (got ${s.length})`,
    });
    return undefined;
  }
  return s;
}

/**
 * Validates and normalizes one record. Used for CSV rows (all strings) and
 * inline edits (JSON, so ids may arrive as numbers). Every problem in the
 * record is reported, not only the first.
 *
 * Normalization: surrounding whitespace is trimmed, so whitespace-only changes
 * never show up as conflicts. Nothing else is changed: email case and the
 * literal "\n" sequences in body are kept exactly (DESIGN.md §6).
 */
export function validateRecord(input: Partial<Record<Column, unknown>>): ValidationResult {
  const errors: FieldError[] = [];
  const id = parseId('id', input.id, errors);
  const postId = parseId('postId', input.postId, errors);
  const name = parseText('name', input.name, errors);
  const email = parseText('email', input.email, errors);
  if (email !== undefined && !EMAIL_RE.test(email)) {
    errors.push({ field: 'email', code: 'invalid_email', message: `"${email}" is not a valid email` });
  }
  const body = parseText('body', input.body, errors);

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { id: id!, postId: postId!, name: name!, email: email!, body: body! } };
}

/** Validates one CSV data row against the header. */
export function validateRow(cells: string[], header: HeaderMap): ValidationResult {
  if (cells.length !== header.columnCount) {
    return {
      ok: false,
      errors: [
        {
          code: 'column_count',
          message: `Expected ${header.columnCount} columns, found ${cells.length}`,
        },
      ],
    };
  }
  const input: Partial<Record<Column, string>> = {};
  for (const col of REQUIRED_COLUMNS) input[col] = cells[header.indexes[col]];
  return validateRecord(input);
}

// ---------------------------------------------------------------- per-file state

/**
 * Spots the same id appearing twice in one file. The first occurrence is
 * kept; later ones are reported, so the result doesn't depend on which copy
 * the database happened to see last.
 */
export class DuplicateIdTracker {
  private readonly firstSeen = new Map<number, number>();

  check(id: number, line: number): FieldError | null {
    const first = this.firstSeen.get(id);
    if (first !== undefined) {
      return {
        field: 'id',
        code: 'duplicate_id',
        message: `id ${id} already appears on line ${first} of this file`,
      };
    }
    this.firstSeen.set(id, line);
    return null;
  }
}

export const MAX_DETAILED_ERRORS = 1000;

export interface ErrorReportJSON {
  invalidRows: number;
  countsByCode: Partial<Record<RowErrorCode, number>>;
  details: RowError[];
  truncated: boolean;
}

/**
 * Collects row errors. Keeps the first MAX_DETAILED_ERRORS in full and exact
 * counts per error type for all of them, so a badly broken file can't flood
 * the database or the UI (DESIGN.md §6).
 */
export class ErrorReport {
  invalidRows = 0;
  readonly countsByCode: Partial<Record<RowErrorCode, number>> = {};
  readonly details: RowError[] = [];
  truncated = false;

  constructor(private readonly maxDetails = MAX_DETAILED_ERRORS) {}

  addRow(line: number, errors: FieldError[]): void {
    this.invalidRows++;
    for (const e of errors) {
      this.countsByCode[e.code] = (this.countsByCode[e.code] ?? 0) + 1;
      if (this.details.length < this.maxDetails) this.details.push({ line, ...e });
      else this.truncated = true;
    }
  }

  toJSON(): ErrorReportJSON {
    return {
      invalidRows: this.invalidRows,
      countsByCode: { ...this.countsByCode },
      details: [...this.details],
      truncated: this.truncated,
    };
  }
}
