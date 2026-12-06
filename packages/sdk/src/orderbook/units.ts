export function parseUnits(text: string, denomination: number): bigint {
  const value = text.trim();
  if (!/^\d+(?:\.\d+)?$/.test(value)) {
    throw new Error(value.startsWith('-') ? 'Amount must be positive.' : 'Enter a plain number, like 12.5.');
  }
  const [whole, fraction = ''] = value.split('.');
  if (fraction.length > denomination) throw new Error(`Use at most ${denomination} decimal places.`);
  const atoms = BigInt(whole) * (10n ** BigInt(denomination))
    + BigInt((fraction + '0'.repeat(denomination)).slice(0, denomination) || '0');
  if (atoms <= 0n) throw new Error('Amount must be positive.');
  return atoms;
}

export function formatUnits(value: string | bigint | number, denomination: number,
                            maximumFractionDigits = 6): string {
  const atoms = BigInt(String(value));
  if (!denomination) return atoms.toLocaleString('en-US');
  const scale = 10n ** BigInt(denomination);
  const whole = atoms / scale;
  const fraction = (atoms % scale).toString().padStart(denomination, '0')
    .slice(0, maximumFractionDigits).replace(/0+$/, '');
  return `${whole.toLocaleString('en-US')}${fraction ? `.${fraction}` : ''}`;
}

/*
 * Lots and whole units. On the wire a quantity is a whole number of LOTS and a
 * price is quote atoms per LOT; a lot is `lot` atoms of the base asset, whose
 * venue denomination is `baseDenomination`. People read and type whole units
 * (0.25 of a token) and a price per whole unit, so every screen converts at
 * the edge with these and never does the arithmetic itself.
 */

/** Base atoms in one whole unit of the base asset. */
const unitAtoms = (baseDenomination: number) => 10n ** BigInt(baseDenomination);

/** Lots in a typed quantity of whole units; throws unless it is a whole number of lots. */
export function lotsFromUnits(text: string, baseDenomination: number, lot: number): bigint {
  const size = BigInt(Math.max(1, lot));
  const step = () => new Error(`Quantity moves in steps of ${formatUnits(size, baseDenomination, baseDenomination)}.`);
  // Finer than an atom is the same mistake as finer than a lot, so it gets the same answer.
  if ((text.trim().split('.')[1]?.length ?? 0) > baseDenomination) throw step();
  const atoms = parseUnits(text, baseDenomination);
  if (atoms % size !== 0n) throw step();
  return atoms / size;
}

/** Whole units a number of lots is, as text. */
export function unitsFromLots(lots: string | bigint | number, baseDenomination: number, lot: number,
                              maximumFractionDigits = baseDenomination): string {
  return formatUnits(BigInt(String(lots)) * BigInt(Math.max(1, lot)), baseDenomination, maximumFractionDigits);
}

/** Quote atoms per lot from quote atoms per whole unit, rounded down to a whole atom. */
export function pricePerLot(perUnit: bigint, baseDenomination: number, lot: number): bigint {
  return (perUnit * BigInt(Math.max(1, lot))) / unitAtoms(baseDenomination);
}

/** Quote atoms per whole unit from quote atoms per lot. Exact whenever a lot divides a unit. */
export function pricePerUnit(perLot: string | bigint | number, baseDenomination: number, lot: number): bigint {
  return (BigInt(String(perLot)) * unitAtoms(baseDenomination)) / BigInt(Math.max(1, lot));
}

/** Lots in a whole-unit step of the base, e.g. 1000 lots of 0.001 in one unit. */
export const lotsPerUnit = (baseDenomination: number, lot: number) =>
  unitAtoms(baseDenomination) / BigInt(Math.max(1, lot));
