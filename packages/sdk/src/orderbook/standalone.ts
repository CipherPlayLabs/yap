/**
 * Standalone pairs (ORDERBOOK.md §18) from the browser: the module a wallet
 * spawns, built so `scripts/standalone.mjs verify` finds it byte-for-byte
 * canonical.
 *
 * The module is the bundled pair.lua plus a 5.3b/c bootstrap literal that names
 * the spawning key, the scheduler and the definition. Everything but that
 * literal is fixed, so a build ships `pairModuleTemplate()`'s two halves and
 * this fills the middle once the spawning key is known.
 */

export interface StandaloneTemplate { prefix: string; suffix: string }

/** The Lua literal for a JSON-like value; keys sorted, as contracts-53b-bundle.mjs writes it. */
export function luaValue(value: unknown): string {
  if (value === null || value === undefined) return 'nil';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error(`Lua number is not a safe integer: ${value}`);
    return String(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `{${value.map(luaValue).join(',')}}`;
  if (typeof value === 'object') {
    const row = value as Record<string, unknown>;
    return `{${Object.keys(row).sort().map((key) => `[${JSON.stringify(key)}]=${luaValue(row[key])}`).join(',')}}`;
  }
  throw new Error(`Cannot encode ${typeof value} as Lua`);
}

const ADDRESS = /^[A-Za-z0-9_-]{43}$/;

/** The bootstrap `lua53bBootstrap()` builds, with the definition in `process`. */
export function standaloneBootstrap({ owner, scheduler, definition }: {
  owner: string; scheduler: string; definition: Record<string, string>;
}) {
  if (!ADDRESS.test(owner)) throw new Error('The spawning key must be a 43-character address');
  if (!ADDRESS.test(scheduler)) throw new Error('The scheduler must be a 43-character address');
  return {
    process: {
      commitments: { owner: { committer: owner, type: 'rsa-pss-sha512' } },
      'scheduler-location': scheduler,
      ...definition,
    },
    'scheduler-location': scheduler,
  };
}

export function standaloneModule(template: StandaloneTemplate, context: {
  owner: string; scheduler: string; definition: Record<string, string>;
}): string {
  return template.prefix + luaValue(standaloneBootstrap(context)) + template.suffix;
}

export interface StandaloneMarket {
  vault: string; creator: string;
  base: string; quote: string; baseToken: string; quoteToken: string;
  /** `Pair-<Key>` limits, e.g. `{ Tick: '1', Lot: '1000000' }`. */
  limits?: Record<string, string>;
  id?: string; name?: string;
}

/** The definition tags, lowercased: a definition travels as signed HTTP headers. */
export function standaloneDefinition(market: StandaloneMarket): Record<string, string> {
  const definition: Record<string, string> = {
    'pair-vault': market.vault, 'pair-mode': 'standalone', 'pair-creator': market.creator,
    'pair-base': market.base, 'pair-quote': market.quote,
    'pair-basetoken': market.baseToken, 'pair-quotetoken': market.quoteToken,
  };
  if (market.id) definition['pair-id'] = market.id;
  if (market.name) definition['pair-name'] = market.name;
  for (const [key, value] of Object.entries(market.limits ?? {})) definition[`pair-${key.toLowerCase()}`] = String(value);
  return definition;
}

// Reads -----------------------------------------------------------------------

export interface PairInfo {
  Pair: string; Name: string; Mode: 'standalone' | 'venue'; Creator?: string; Owner: string; Vault: string;
  Base: string; Quote: string; Tokens?: Record<string, string>; Backing?: Record<string, string>;
  Status: string; Tick: number; Lot: number; TakerBps: number; Paused: boolean;
  Market?: string; MinBase?: number; MinValue?: number; CreationCost?: number;
}
export interface PairLevel { price: number; quantity: number; orders?: number }
export interface PairBook {
  bestBid?: number; bestAsk?: number; tick: number; lot: number;
  depth: { bids: PairLevel[]; asks: PairLevel[] };
}
/** `[seconds, price, quantity, takerBought]`. */
export type PairTapeRow = [number, number, number, boolean | number];
export interface PairLaunch {
  status: string; base: string; quote: string; netBase: string; burned: string; totalShares: string;
  virtualQuote?: string; orders: number;
}
export interface PairAccount {
  account: string; free: Record<string, string>;
  orders?: Array<{ id: string; side: 'buy' | 'sell'; price: number; remaining: number; quantity: number }>;
}

// Trading ---------------------------------------------------------------------

/** One `X-Then` / `Batch` step. Prices are quote atoms per LOT; quantities are lots. */
export type PairStep =
  | { op: 'place'; side: 'buy' | 'sell'; price: string; quantity: string; tif: 'gtc' | 'ioc' | 'fok' | 'postonly' }
  | { op: 'withdraw'; asset: string; quantity: string };

/** What an order reserves in the asset it pays with: lots x lot to sell; value, taker fee and creation cost to buy. */
export function pairOrderNeed(side: 'buy' | 'sell', price: bigint, lots: bigint, lot: bigint,
  takerBps: number, creationCost = 0): bigint {
  if (lots <= 0n || (side === 'buy' && price <= 0n)) return 0n;
  if (side === 'sell') return lots * lot;
  const value = price * lots;
  return value + (value * BigInt(takerBps) + 9999n) / 10000n + BigInt(creationCost);
}

export interface PairOrderInput {
  side: 'buy' | 'sell'; price: bigint; lots: bigint; lot: bigint;
  takerBps: number; creationCost?: number; tif: 'gtc' | 'ioc' | 'fok' | 'postonly';
  /** The pay asset already free on the pair. */
  free: bigint;
  base: string; quote: string;
  /** Send what the order bought straight back to the wallet, in the same message. */
  withdrawFill?: boolean;
}
export interface PairOrderPlan {
  /** The asset the order pays with. */
  pay: string; need: bigint;
  /** What has to arrive with the order; 0 means the free balance covers it and no transfer is signed. */
  transfer: bigint;
  steps: PairStep[];
}

/** The steps for one order, and how much of the pay asset has to travel with them. */
export function planPairOrder(input: PairOrderInput): PairOrderPlan {
  const { side, price, lots, lot, base, quote } = input;
  const need = pairOrderNeed(side, price, lots, lot, input.takerBps, input.creationCost ?? 0);
  const steps: PairStep[] = [{ op: 'place', side, price: price.toString(), quantity: lots.toString(), tif: input.tif }];
  if (input.withdrawFill) steps.push({ op: 'withdraw', asset: side === 'buy' ? base : quote, quantity: 'all' });
  return { pay: side === 'buy' ? quote : base, need, transfer: need > input.free ? need - input.free : 0n, steps };
}

/** Walk one side of the book for `lots`: the worst price reached and what is there at or better than `limit`. */
export function sweepLevels(levels: PairLevel[], lots: number, limit?: { side: 'buy' | 'sell'; price: number }) {
  let available = 0; let price = 0;
  if (lots <= 0) return { price, available };
  for (const row of levels) {
    if (limit && (limit.side === 'buy' ? row.price > limit.price : row.price < limit.price)) break;
    available += row.quantity; price = row.price;
    if (available >= lots) break;
  }
  return { price, available };
}

/** The most lots `funds` buys at `price`, fee and creation cost included. */
export function maxBuyLots(funds: bigint, price: bigint, takerBps: number, creationCost = 0): bigint {
  const left = funds - BigInt(creationCost);
  if (price <= 0n || left <= 0n) return 0n;
  let lots = (left * 10000n) / (price * (10000n + BigInt(takerBps)));
  while (lots > 0n && pairOrderNeed('buy', price, lots, 1n, takerBps, creationCost) > funds) lots -= 1n;
  return lots;
}

/** The most lots a market buy can take with `funds`: each size escrows at the level it would sweep to. */
export function maxMarketBuyLots(asks: PairLevel[], funds: bigint, takerBps: number, creationCost = 0): number {
  let best = 0; let swept = 0;
  for (const row of asks) {
    const before = swept; swept += row.quantity;
    const afford = Number(maxBuyLots(funds, BigInt(row.price), takerBps, creationCost));
    if (afford <= before) break;
    best = Math.min(swept, afford);
  }
  return best;
}

export interface LaunchCurve {
  sold: bigint; supply: bigint; raised: bigint;
  /** The curve's current price, quote atoms per lot: (real + virtual quote) / lots left. */
  lotPrice: bigint;
  /** Percent of the curve's supply sold, and of its shares burned. */
  soldPct: number; burnedPct: number;
}

/** The `launch` strategy vault (ORDERBOOK.md §18) as a curve: sold against what went in, and how much is burned. */
export function launchCurve(launch: PairLaunch | undefined | null, lot: bigint): LaunchCurve | null {
  if (!launch) return null;
  const supply = BigInt(launch.netBase || '0');
  const left = BigInt(launch.base || '0');
  const raised = BigInt(launch.quote || '0');
  const lots = lot > 0n ? left / lot : 0n;
  const lotPrice = lots > 0n ? (raised + BigInt(launch.virtualQuote ?? '0')) / lots : 0n;
  const sold = supply > left ? supply - left : 0n;
  const shares = BigInt(launch.totalShares || '0');
  const pct = (part: bigint, whole: bigint) => (whole > 0n ? Number((part * 10_000n) / whole) / 100 : 0);
  return { sold, supply, raised, lotPrice, soldPct: pct(sold, supply), burnedPct: pct(BigInt(launch.burned || '0'), shares) };
}

/**
 * Where a pair process id belongs, from its own `pairinfo` and the venue's registry.
 *
 * `venue`: registered, shown by the venue terminal. `unapproved`: a standalone
 * pair one of OUR vaults owns, shown on its own and labelled. `foreign`:
 * anything else, including a process that only claims to be a pair.
 */
export type PairAccess = 'venue' | 'unapproved' | 'foreign';
export function pairAccess(pair: string, info: Pick<PairInfo, 'Mode' | 'Vault'> | null | undefined,
  registered: Iterable<string>, vaults: readonly string[]): PairAccess {
  if ([...registered].includes(pair)) return 'venue';
  if (info?.Mode === 'standalone' && typeof info.Vault === 'string' && vaults.includes(info.Vault)) return 'unapproved';
  return 'foreign';
}
