/**
 * Money helpers (scope U10). Amounts are validated and added up as whole cents, never as floating-point rands:
 * 0.1 + 0.2 is not 0.3 in binary floating point, and a payroll total must be exact.
 */
const MONEY = /^\d{1,10}(\.\d{1,2})?$/;

/** Parse user input ("412.80", 412.8, "1 250,00") into cents. Returns null when it is not a valid amount. */
export function toCents(input: unknown): number | null {
  if (input === null || input === undefined || input === "") return null;
  const s = (typeof input === "number" ? String(input) : String(input).trim()).replace(/\s/g, "").replace(/^R/i, "").replace(",", ".");
  if (!MONEY.test(s)) return null;
  const [rands, cents = ""] = s.split(".");
  return Number(rands) * 100 + Number(cents.padEnd(2, "0"));
}

/** Cents to the two-decimal number stored in numeric(12,2) columns. */
export const fromCents = (cents: number): number => Number((cents / 100).toFixed(2));

/** "R 1 250.00" */
export function formatRand(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}R ${Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ")}.${String(abs % 100).padStart(2, "0")}`;
}
