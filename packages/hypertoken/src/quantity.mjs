/**
 * Exact integer quantities, the JS twin of the ledger's `int()` narrowing.
 *
 * Every amount is a bigint inside the library and a plain decimal string on
 * the wire. "1e3", "0x10", "25.0", " 5", "+5", "-5", 5.5 and NaN are refused,
 * never rounded: a float that slips through is stored that way forever.
 */

/** Largest quantity the ledgers hold exactly (pusd.lua `EXACT_LIMIT - 1`). */
export const MAX_QUANTITY = 2n ** 53n - 1n;

const DIGITS = /^(0|[1-9][0-9]*)$/;

/**
 * Parse a quantity. Accepts a bigint, a safe non-negative integer number, or a
 * canonical decimal string. Throws on anything else.
 * @param {unknown} value
 * @param {{ positive?: boolean, max?: bigint, what?: string }} [opts]
 * @returns {bigint}
 */
export function quantity(value, { positive = true, max = MAX_QUANTITY, what = 'Quantity' } = {}) {
  let n;
  if (typeof value === 'bigint') n = value;
  else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error(`${what} must be a whole number`);
    n = BigInt(value);
  } else if (typeof value === 'string') {
    if (!DIGITS.test(value)) throw new Error(`${what} must be a whole number of atoms`);
    n = BigInt(value);
  } else throw new Error(`${what} is required`);
  if (n < 0n) throw new Error(`${what} must not be negative`);
  if (positive && n === 0n) throw new Error(`${what} must be positive`);
  if (n > max) throw new Error(`${what} exceeds the exact limit`);
  return n;
}

/** A published counter or balance: exact digits or null. Never a float. */
export function atoms(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  if (typeof value === 'string' && DIGITS.test(value)) return BigInt(value);
  return null;
}

/** Same as atoms() but 0n for absent values. Malformed values still throw. */
export function atomsOr0(value, what = 'value') {
  if (value === undefined || value === null || value === '') return 0n;
  const n = atoms(value);
  if (n === null) throw new Error(`${what} is not an exact integer: ${String(value).slice(0, 40)}`);
  return n;
}

/** Format atoms with `decimals` places, trailing zeros trimmed to two. */
export function formatAtoms(value, decimals = 6) {
  const n = typeof value === 'bigint' ? value : atomsOr0(value);
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const unit = 10n ** BigInt(decimals);
  const whole = (abs / unit).toLocaleString('en-US');
  let frac = (abs % unit).toString().padStart(decimals, '0').replace(/0+$/, '');
  if (frac.length < 2 && decimals >= 2) frac = frac.padEnd(2, '0');
  return `${neg ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}

/** Parse a human decimal ("12.5") into atoms with `decimals` places. Strict. */
export function parseDecimal(text, decimals = 6) {
  const s = String(text ?? '').trim();
  const m = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/.exec(s) || /^()\.([0-9]+)$/.exec(s);
  if (!m) throw new Error('Enter an amount like 12.5');
  const frac = m[2] ?? '';
  if (frac.length > decimals) throw new Error(`At most ${decimals} decimal places`);
  return quantity((BigInt(m[1] || '0') * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0')).toString());
}

export const ID = /^[A-Za-z0-9_-]{43}$/;
export const isId = (value) => typeof value === 'string' && ID.test(value);
