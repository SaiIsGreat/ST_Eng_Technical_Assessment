import { CsvError, parse } from 'csv-parse';
import { Readable } from 'node:stream';
import {
  CsvFileError,
  DuplicateIdTracker,
  ErrorReport,
  type ErrorReportJSON,
  type FieldError,
  type HeaderMap,
  type RecordInput,
  validateHeader,
  validateRow,
} from './validator.js';

export interface ParsedRow {
  /** File line the record starts on (1-based; the header is line 1). */
  line: number;
  cells: string[];
}

/**
 * Streams CSV records as raw string cells.
 *
 * - Strips a UTF-8 byte-order mark (data.csv starts with one).
 * - Handles quoted fields with commas, doubled quotes and real line breaks,
 *   and both LF and CRLF line endings.
 * - Skips blank lines, and rows whose cells are all blank (spreadsheet
 *   exports often end with rows of bare commas). Rows with the wrong number
 *   of cells are passed through; the validator reports them.
 * - Follows RFC 4180 quoting strictly. Broken quoting throws CsvFileError:
 *   after a bad quote the parser can't tell where the next record starts,
 *   so later rows can't be trusted.
 */
export async function* parseCsvRows(
  input: Readable | string | Buffer,
): AsyncGenerator<ParsedRow> {
  const parser = parse({
    bom: true,
    relax_column_count: true,
    skip_empty_lines: true,
    info: true,
  });
  const source = typeof input === 'string' || Buffer.isBuffer(input) ? Readable.from([input]) : input;
  // pipe() doesn't forward source errors, so do it by hand.
  source.on('error', (err) => parser.destroy(err));
  source.pipe(parser);

  try {
    for await (const { record, info } of parser as AsyncIterable<{
      record: string[];
      info: { lines: number };
    }>) {
      // info.lines is the line the record *ends* on; count back over any
      // line breaks inside quoted fields to get the line it starts on.
      if (record.every((cell) => cell.trim() === '')) continue;
      const innerBreaks = record.reduce((n, cell) => n + countNewlines(cell), 0);
      yield { line: info.lines - innerBreaks, cells: record };
    }
  } catch (err) {
    if (err instanceof CsvError) {
      const line = typeof err.lines === 'number' ? err.lines : undefined;
      throw new CsvFileError(
        'malformed_csv',
        `Malformed CSV${line ? ` near line ${line}` : ''}: ${firstSentence(err.message)}`,
        line,
      );
    }
    throw err;
  }
}

function countNewlines(s: string): number {
  let n = 0;
  for (let i = s.indexOf('\n'); i !== -1; i = s.indexOf('\n', i + 1)) n++;
  return n;
}

function firstSentence(message: string): string {
  return message.split(':')[0] ?? message;
}

// ---------------------------------------------------------------- full read

export interface ValidRow {
  line: number;
  record: RecordInput;
}

export interface RejectedRow {
  line: number;
  /** Cells exactly as parsed, for the downloadable errors.csv. */
  cells: string[];
  errors: FieldError[];
}

export interface CsvReadResult {
  header: HeaderMap;
  valid: ValidRow[];
  rejected: RejectedRow[];
  totalRows: number;
  report: ErrorReportJSON;
  warnings: string[];
}

/**
 * Parses and validates a whole file before anything is written, so a file
 * with a broken structure (bad header, malformed quoting) imports nothing.
 * Memory is bounded by the upload size limit (10 MB).
 *
 * File-level problems throw CsvFileError. Row-level problems are collected
 * in `rejected` and `report`, and the remaining rows are returned in `valid`.
 */
export async function readCsv(input: Readable | string | Buffer): Promise<CsvReadResult> {
  let header: HeaderMap | undefined;
  const valid: ValidRow[] = [];
  const rejected: RejectedRow[] = [];
  const report = new ErrorReport();
  const duplicates = new DuplicateIdTracker();

  for await (const { line, cells } of parseCsvRows(input)) {
    if (!header) {
      header = validateHeader(cells);
      continue;
    }
    const result = validateRow(cells, header);
    const errors = result.ok ? [] : result.errors;
    if (result.ok) {
      const dup = duplicates.check(result.value.id, line);
      if (dup) errors.push(dup);
    }
    if (errors.length === 0 && result.ok) {
      valid.push({ line, record: result.value });
    } else {
      report.addRow(line, errors);
      rejected.push({ line, cells, errors });
    }
  }

  if (!header) throw new CsvFileError('empty_file', 'The file is empty');
  const totalRows = valid.length + rejected.length;
  if (totalRows === 0) {
    throw new CsvFileError('no_data_rows', 'The file has a header but no data rows');
  }

  const warnings = [...header.warnings];
  if (rejected.length * 2 > totalRows) {
    warnings.push(
      `${rejected.length} of ${totalRows} rows are invalid. This may be the wrong file.`,
    );
  }

  return { header, valid, rejected, totalRows, report: report.toJSON(), warnings };
}
