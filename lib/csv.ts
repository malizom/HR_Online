/**
 * One CSV cell for an export. Quotes where needed, and stops a spreadsheet from running text as a formula:
 * a value that starts with = + - or @ and is not a plain number is prefixed with an apostrophe.
 */
export function csvCell(v: unknown): string {
  let s = String(v ?? "");
  if (/^[=+\-@\t\r]/.test(s) && !/^[+-]?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** A real calendar date in YYYY-MM-DD (2026-02-31 is not one). */
export const isRealDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
