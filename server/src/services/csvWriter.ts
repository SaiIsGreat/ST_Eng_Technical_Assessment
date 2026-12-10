/** Formats one CSV line (RFC 4180): quote when needed, double inner quotes. */
export function toCsvLine(cells: readonly (string | number)[]): string {
  return cells.map(escapeCell).join(',') + '\r\n';
}

function escapeCell(value: string | number): string {
  const s = String(value);
  return /[",\r\n]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
