// Money helpers (PROJECT_BRIEF §6.4). Integers only: USD as cents, GEL as tetri, test USDC as
// base units (6 decimals, bigint). Python mirror: python/autobroker_shared/money.py.

export type Rounding = "up" | "down" | "nearest"; // up = ceil, down = floor, nearest = half up

/** 1 cent = 10,000 test-USDC base units (6 decimals). */
export const BASE_UNITS_PER_CENT = 10_000n;
const FX_SCALE = 10_000; // FX rates are kept to 4 decimals: 2.71 -> 27100

function assertAmount(name: string, n: number): void {
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer, got ${n}`);
  }
}

/** floor/ceil/half-up of a * b / d, for non-negative integers, exact (uses bigint inside). */
export function mulDiv(a: number, b: number, d: number, rounding: Rounding): number {
  assertAmount("a", a); assertAmount("b", b); assertAmount("d", d);
  if (d === 0) throw new RangeError("d must be > 0");
  const num = BigInt(a) * BigInt(b);
  const den = BigInt(d);
  let q = num / den;
  const r = num % den;
  if (r !== 0n && (rounding === "up" || (rounding === "nearest" && 2n * r >= den))) q += 1n;
  const out = Number(q);
  if (!Number.isSafeInteger(out)) throw new RangeError("result is not a safe integer");
  return out;
}

export function centsToBaseUnits(cents: number): bigint {
  assertAmount("cents", cents);
  return BigInt(cents) * BASE_UNITS_PER_CENT;
}

/** Exact conversion; throws if the amount is not a whole number of cents. */
export function baseUnitsToCents(units: bigint): number {
  if (units < 0n) throw new RangeError("units must be >= 0");
  if (units % BASE_UNITS_PER_CENT !== 0n) throw new RangeError(`${units} is not a whole cent`);
  return Number(units / BASE_UNITS_PER_CENT);
}

/** A USD->GEL rate kept as an integer with 4 decimals (e4 = rate * 10,000). */
export interface FxRate { readonly e4: number }

/** Parses "2.71" (or 2.71) into an FxRate, half up at the 4th decimal. Plain decimals only. */
export function fxRate(value: string | number): FxRate {
  const text = typeof value === "number" ? String(value) : value.trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!m) throw new RangeError(`not a plain decimal rate: ${text}`);
  const frac = (m[2] ?? "").padEnd(5, "0");
  let e4 = Number(m[1]) * FX_SCALE + Number(frac.slice(0, 4));
  if (Number(frac[4]) >= 5) e4 += 1;
  if (e4 <= 0) throw new RangeError("rate must be > 0");
  return { e4 };
}

/** tetri = cents * rate (1 cent at 2.71 GEL/USD is 2.71 tetri). Costs round up by default. */
export function usdCentsToTetri(cents: number, fx: FxRate, rounding: Rounding = "up"): number {
  return mulDiv(cents, fx.e4, FX_SCALE, rounding);
}

/** cents = tetri / rate. Budgets round down by default (never promise more than the user has). */
export function tetriToUsdCents(tetri: number, fx: FxRate, rounding: Rounding = "down"): number {
  return mulDiv(tetri, FX_SCALE, fx.e4, rounding);
}

/** Parses user text like "1,234.56", "1 234,56" or "20000" into minor units (cents or tetri). */
export function parseMinorUnits(text: string): number {
  const t = text.trim().replace(/[\s ]/g, "");
  // Optional thousands groups with one consistent separator, then an optional decimal mark
  // (the other one) with at most 2 digits.
  const m = /^(\d{1,3}(?:([.,])\d{3}(?:\2\d{3})*)?|\d+)(?:([.,])(\d{1,2}))?$/.exec(t);
  if (!m || (m[2] && m[3] && m[2] === m[3])) throw new RangeError(`not an amount: ${text}`);
  const whole = Number(m[1].replace(/[.,]/g, ""));
  const frac = Number((m[4] ?? "").padEnd(2, "0"));
  const out = whole * 100 + frac;
  if (!Number.isSafeInteger(out)) throw new RangeError("amount too large");
  return out;
}

function groupThousands(n: number, sep: string): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, sep);
}

/** "$1,234.56" */
export function formatUsd(cents: number): string {
  assertAmount("cents", cents);
  return `$${groupThousands(Math.trunc(cents / 100), ",")}.${String(cents % 100).padStart(2, "0")}`;
}

/** Georgian style: "27 500,00 ₾" (non-breaking spaces). */
export function formatGel(tetri: number): string {
  assertAmount("tetri", tetri);
  const whole = groupThousands(Math.trunc(tetri / 100), " ");
  return `${whole},${String(tetri % 100).padStart(2, "0")} ₾`;
}
