import { describe, expect, it } from 'vitest';
import { parseCsvRows } from '../src/services/csvParser.js';
import { toCsvLine } from '../src/services/csvWriter.js';

describe('toCsvLine', () => {
  it('leaves plain cells unquoted', () => {
    expect(toCsvLine(['a', 1, 'b c'])).toBe('a,1,b c\r\n');
  });

  it.each([
    ['a,b', '"a,b"'],
    ['say "hi"', '"say ""hi"""'],
    ['two\nlines', '"two\nlines"'],
    [' padded ', '" padded "'],
    ['', ''],
  ])('escapes %j as %j', (cell, expected) => {
    expect(toCsvLine([cell])).toBe(`${expected}\r\n`);
  });

  it('round-trips through the parser unchanged', async () => {
    const cells = ['x, y', 'say "hi"', 'multi\nline', '  spaced  ', 'literal\\n', 'Zoë'];
    const out = [];
    for await (const r of parseCsvRows(toCsvLine(cells))) out.push(r.cells);
    expect(out).toEqual([cells]);
  });
});
