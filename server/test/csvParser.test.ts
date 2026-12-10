import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseCsvRows, readCsv } from '../src/services/csvParser.js';
import { CsvFileError, MAX_DETAILED_ERRORS } from '../src/services/validator.js';

const SAMPLE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data.csv');
const HEADER = 'postId,id,name,email,body';

async function rows(input: string | Buffer | Readable) {
  const out = [];
  for await (const r of parseCsvRows(input)) out.push(r);
  return out;
}

async function fileError(promise: Promise<unknown>): Promise<CsvFileError> {
  try {
    await promise;
  } catch (e) {
    if (e instanceof CsvFileError) return e;
    throw e;
  }
  throw new Error('expected CsvFileError');
}

const csv = (...lines: string[]) => lines.join('\n') + '\n';

describe('parseCsvRows', () => {
  it('strips a UTF-8 BOM from the first header cell', async () => {
    const [first] = await rows('﻿"postId","id"\n1,2\n');
    expect(first!.cells).toEqual(['postId', 'id']);
  });

  it('strips a BOM given as raw bytes', async () => {
    const buf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('a,b\n1,2\n')]);
    expect((await rows(buf))[0]!.cells).toEqual(['a', 'b']);
  });

  it('numbers lines from 1, header included', async () => {
    expect((await rows('a\nb\nc\n')).map((r) => r.line)).toEqual([1, 2, 3]);
  });

  it('handles quoted commas and doubled quotes', async () => {
    const [, row] = await rows('a,b\n"x, y","say ""hi"""\n');
    expect(row!.cells).toEqual(['x, y', 'say "hi"']);
  });

  it('keeps real line breaks inside quotes and reports the start line', async () => {
    const r = await rows('h1,h2\n"multi\nline\ntext",1\nnext,2\n');
    expect(r[1]).toEqual({ line: 2, cells: ['multi\nline\ntext', '1'] });
    expect(r[2]).toEqual({ line: 5, cells: ['next', '2'] });
  });

  it('keeps literal backslash-n sequences untouched', async () => {
    const [, row] = await rows('a\n"one\\ntwo"\n');
    expect(row!.cells[0]).toBe('one\\ntwo');
  });

  it('handles CRLF line endings', async () => {
    const r = await rows('a,b\r\n1,2\r\n3,4\r\n');
    expect(r.map((x) => x.cells)).toEqual([['a', 'b'], ['1', '2'], ['3', '4']]);
  });

  it('handles a missing trailing newline', async () => {
    expect((await rows('a\n1')).map((r) => r.cells)).toEqual([['a'], ['1']]);
  });

  it('skips blank lines but keeps line numbers accurate', async () => {
    const r = await rows('a\n\n1\n\n\n2\n');
    expect(r).toEqual([
      { line: 1, cells: ['a'] },
      { line: 3, cells: ['1'] },
      { line: 6, cells: ['2'] },
    ]);
  });

  it('passes rows with the wrong number of cells through', async () => {
    expect((await rows('a,b\n1\n1,2,3\n')).map((r) => r.cells.length)).toEqual([2, 1, 3]);
  });

  it('skips rows whose cells are all blank', async () => {
    const r = await rows('a,b\n1,2\n,\n , \n3,4\n');
    expect(r).toEqual([
      { line: 1, cells: ['a', 'b'] },
      { line: 2, cells: ['1', '2'] },
      { line: 5, cells: ['3', '4'] },
    ]);
  });

  it('rejects a stray quote inside an unquoted field (strict RFC 4180)', async () => {
    const e = await fileError(rows('a\nab"c\n'));
    expect(e.code).toBe('malformed_csv');
    expect(e.line).toBe(2);
  });

  it('yields nothing for empty input', async () => {
    expect(await rows('')).toEqual([]);
  });

  it('reads a stream that splits a multi-byte character across chunks', async () => {
    const bytes = Buffer.from('name\nZoë 😀\n');
    const chunks = [...bytes].map((b) => Buffer.from([b])); // one byte per chunk
    const r = await rows(Readable.from(chunks));
    expect(r[1]!.cells).toEqual(['Zoë 😀']);
  });

  it('rejects text after a closing quote as malformed, with the line', async () => {
    const e = await fileError(rows('a,b\n1,2\n"x"y,3\n'));
    expect(e.code).toBe('malformed_csv');
    expect(e.line).toBe(3);
    expect(e.message).toBe('Malformed CSV near line 3: Invalid Closing Quote');
  });

  it('rejects an unclosed quote as malformed', async () => {
    const e = await fileError(rows('a,b\n"open,1\n2,3\n'));
    expect(e.code).toBe('malformed_csv');
    expect(e.message).toContain('Quote Not Closed');
  });

  it('passes through errors from the input stream', async () => {
    const broken = new Readable({
      read() {
        this.destroy(new Error('disk read failed'));
      },
    });
    await expect(rows(broken)).rejects.toThrow('disk read failed');
  });
});

describe('readCsv', () => {
  it('reads the sample data.csv: 500 valid rows, no errors', async () => {
    const result = await readCsv(await readFile(SAMPLE));
    expect(result.totalRows).toBe(500);
    expect(result.valid).toHaveLength(500);
    expect(result.rejected).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.valid[0]).toEqual({
      line: 2,
      record: {
        postId: 1,
        id: 1,
        name: 'id labore ex et quam laborum',
        email: 'Eliseo@gardner.biz',
        body:
          'laudantium enim quasi est quidem magnam voluptate ipsam eos\\ntempora quo necessitatibus' +
          '\\ndolor quam autem quasi\\nreiciendis et nam sapiente accusantium',
      },
    });
    expect(result.valid.at(-1)!.record.id).toBe(500);
  });

  it('keeps valid rows and reports invalid ones with line numbers', async () => {
    const result = await readCsv(
      csv(
        HEADER,
        '1,1,ok,a@x.io,body',
        '1,abc,bad id,b@x.io,body',
        '1,3,ok,c@x.io,body',
        '1,4,bad email,not-an-email,body',
        '1,5,short row',
      ),
    );
    expect(result.valid.map((v) => v.record.id)).toEqual([1, 3]);
    expect(result.rejected.map((r) => r.line)).toEqual([3, 5, 6]);
    expect(result.rejected[0]!.cells).toEqual(['1', 'abc', 'bad id', 'b@x.io', 'body']);
    expect(result.report.invalidRows).toBe(3);
    expect(result.report.countsByCode).toEqual({
      not_integer: 1,
      invalid_email: 1,
      column_count: 1,
    });
  });

  it('keeps the first copy of a duplicated id and rejects the rest', async () => {
    const result = await readCsv(
      csv(HEADER, '1,7,first,a@x.io,b', '1,8,other,b@x.io,b', '1,7,second,c@x.io,b', '1,007,third,d@x.io,b'),
    );
    expect(result.valid.map((v) => v.record.name)).toEqual(['first', 'other']);
    expect(result.rejected.map((r) => r.errors[0]!.message)).toEqual([
      'id 7 already appears on line 2 of this file',
      'id 7 already appears on line 2 of this file',
    ]);
  });

  it('does not count an invalid row toward duplicate detection', async () => {
    const result = await readCsv(csv(HEADER, '1,7,,a@x.io,b', '1,7,valid,b@x.io,b'));
    expect(result.valid.map((v) => v.record.name)).toEqual(['valid']);
  });

  it('reports the right line for rows after a multi-line field', async () => {
    const result = await readCsv(csv(HEADER, '1,1,n,a@x.io,"multi\nline"', '1,x,n,b@x.io,b'));
    expect(result.rejected[0]!.line).toBe(4);
  });

  it('ignores extra columns with a warning', async () => {
    const result = await readCsv(csv(`${HEADER},notes`, '1,1,n,a@x.io,b,extra'));
    expect(result.valid).toHaveLength(1);
    expect(result.warnings).toEqual(['Ignoring extra column(s): notes']);
  });

  it('warns when more than half the rows are invalid but still imports the rest', async () => {
    const result = await readCsv(csv(HEADER, '1,1,n,a@x.io,b', 'x', 'y'));
    expect(result.valid).toHaveLength(1);
    expect(result.warnings).toEqual(['2 of 3 rows are invalid. This may be the wrong file.']);
  });

  it('does not warn at exactly half invalid', async () => {
    const result = await readCsv(csv(HEADER, '1,1,n,a@x.io,b', 'x'));
    expect(result.warnings).toEqual([]);
  });

  it('returns a result when every row is invalid', async () => {
    const result = await readCsv(csv(HEADER, 'x', 'y'));
    expect(result.valid).toEqual([]);
    expect(result.report.invalidRows).toBe(2);
  });

  it('caps detailed errors on a very broken file, counts stay exact', async () => {
    const bad = Array.from({ length: MAX_DETAILED_ERRORS + 500 }, (_, i) => `1,${i + 1},n,bad,b`);
    const result = await readCsv(csv(HEADER, ...bad));
    expect(result.report.invalidRows).toBe(MAX_DETAILED_ERRORS + 500);
    expect(result.report.countsByCode).toEqual({ invalid_email: MAX_DETAILED_ERRORS + 500 });
    expect(result.report.details).toHaveLength(MAX_DETAILED_ERRORS);
    expect(result.report.truncated).toBe(true);
    // Every rejected row is still kept for errors.csv.
    expect(result.rejected).toHaveLength(MAX_DETAILED_ERRORS + 500);
  });

  it.each([
    ['an empty file', ''],
    ['only blank lines', '\n\n\r\n'],
    ['only a BOM', '\uFEFF'],
    ['only bare commas', ',,,,\n,,,,\n'],
  ])('rejects %s', async (_label, input) => {
    expect((await fileError(readCsv(input))).code).toBe('empty_file');
  });

  it('rejects a header with no data rows', async () => {
    expect((await fileError(readCsv(csv(HEADER)))).code).toBe('no_data_rows');
  });

  it('rejects a file with a missing column before reading rows', async () => {
    const e = await fileError(readCsv(csv('postId,id,name,body', '1,1,n,b')));
    expect(e.code).toBe('missing_columns');
  });

  it('rejects malformed quoting anywhere in the file, even after good rows', async () => {
    const e = await fileError(readCsv(csv(HEADER, '1,1,n,a@x.io,b', '1,2,"bad"quote,b@x.io,b')));
    expect(e.code).toBe('malformed_csv');
    expect(e.line).toBe(3);
  });
});
