const ID = /^[A-Za-z0-9_-]{43}$/;
const DAY = 86_400_000;
const MAX_AMOUNT = 9_007_199_254_740_991n;

export type CreateFields = {
  token: string; name: string; ticker: string; denomination: string;
  threshold: string; deposit: string; votingDays: string; quorum: string; pass: string; unstakeDays: string; maxActive: string;
};

function whole(text: string, label: string, min: number, max: number) {
  const value = Number(text);
  if (!/^\d+$/.test(text.trim()) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

/** Convert decimals exactly, without rounding an invalid rule into a valid one. */
function scaled(text: string, scale: bigint, label: string): bigint {
  if (!/^\d+(?:\.\d+)?$/.test(text.trim())) throw new Error(`${label} must be a non-negative number.`);
  const [integer, fraction = ''] = text.trim().split('.');
  const divisor = 10n ** BigInt(fraction.length);
  const numerator = BigInt(integer + fraction) * scale;
  if (numerator % divisor !== 0n) throw new Error(`${label} has too many decimal places.`);
  return numerator / divisor;
}

export function tokenTags(f: CreateFields) {
  if (!ID.test(f.token.trim())) throw new Error('Enter a 43-character token process ID.');
  const name = f.name.trim();
  if (!name) throw new Error('Enter a DAO name.');
  if (new TextEncoder().encode(name).length > 64) throw new Error('DAO name must fit within 64 UTF-8 bytes.');
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new Error('DAO name cannot contain control characters.');
  const ticker = f.ticker.trim();
  if (!ticker) throw new Error('Enter the token ticker.');
  if (new TextEncoder().encode(ticker).length > 32) throw new Error('Ticker must fit within 32 UTF-8 bytes.');
  return {
    name, 'Dao-Name': name, 'Dao-Token': f.token.trim(), 'Dao-Ticker': ticker,
    'Dao-Denomination': String(whole(f.denomination, 'Decimals', 0, 18)),
  };
}

export function ruleTags(f: CreateFields) {
  const denomination = whole(f.denomination, 'Decimals', 0, 18);
  const amount = (value: string, label: string) => {
    const atoms = scaled(value, 10n ** BigInt(denomination), label);
    if (atoms > MAX_AMOUNT) throw new Error(`${label} must be below 2⁵³ atomic units.`);
    return atoms.toString();
  };
  const period = (value: string, label: string, minimum: number) => {
    const ms = scaled(value, BigInt(DAY), label);
    if (ms < BigInt(minimum) || ms > BigInt(365 * DAY)) {
      throw new Error(`${label} must be between ${minimum ? '1 minute' : '0 days'} and 365 days.`);
    }
    return ms.toString();
  };
  const percent = (value: string, label: string, maximum: number) => {
    const bps = scaled(value, 100n, label);
    if (bps > BigInt(maximum)) throw new Error(`${label} must be between 0% and ${maximum / 100}%.`);
    return bps.toString();
  };
  return {
    'Proposal-Threshold': amount(f.threshold, 'Stake to propose'),
    'Proposal-Deposit': amount(f.deposit, 'Proposal deposit'),
    'Voting-Period': period(f.votingDays, 'Voting period', 60_000),
    'Quorum-Bps': percent(f.quorum, 'Quorum', 10_000),
    'Pass-Bps': percent(f.pass, 'Pass threshold', 9_999),
    'Unstake-Delay': period(f.unstakeDays, 'Unstake delay', 0),
    // The contract defaults Max-Proposals-Per-Proposer to 1.
    'Max-Active-Proposals': String(whole(f.maxActive, 'Max open proposals', 1, 100)),
  };
}

/** No Dao-Admin: the DAO is its own admin (dao.lua refuses the tag). */
export function createTags(f: CreateFields) {
  return { ...tokenTags(f), ...ruleTags(f) };
}

/** A payout may be resent, so the token must pay each transfer sequence once. */
export function assertSequenced(info: { ProcessTransferProtocol?: unknown } | null | undefined) {
  if (info?.ProcessTransferProtocol !== 'sequenced-v1') {
    throw new Error('This token does not publish sequenced transfers (sequenced-v1).');
  }
}
