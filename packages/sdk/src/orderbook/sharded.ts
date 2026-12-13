/**
 * The sharded venue, seen from a browser: one vault, many pair processes,
 * presented as the single venue every screen already knows how to draw.
 * ORDERBOOK.md §16.
 *
 * A caller hands over a vault id and gets the same reads (info, markets, book,
 * tape, candles, supply, position) and writes (place, amend, cancel,
 * cancelAll, withdraw, deposit) the one-process venue has. Underneath:
 *
 *   - reads fan out to every pair the vault's registry (`vaultpairs`) lists;
 *   - a position is the SUM of what an account holds at the vault and at every
 *     pair, with the order ids made unique across pairs;
 *   - a write goes to whichever process holds the funds, and when they are
 *     somewhere else the client builds ONE signed batch that moves them there
 *     and runs the order on arrival.
 *
 * No imports: transport is injected, so the game UI and the standalone app
 * can both use this over their own signers.
 */

/**
 * A pair publishes its intraday candles in two keys (pair.lua, "Candles"):
 *
 *   `paircandles`       the whole series per interval, written when a trade
 *                       opens a new minute;
 *   `paircandles-live`  the bar the latest trade changed, one row per
 *                       interval, written on every trade.
 *
 * Re-encoding 180 + 96 bars on every trade was ~1.6 M Luerl reductions a fill,
 * so the series is only rewritten once a minute and a reader folds the live
 * bar in by bucket: same bucket replaces, a newer bucket appends.
 */

/** bucket, open, high, low, close, base volume, quote volume, fills, taker-bought */
export type CandleRow = [number, number, number, number, number, number, number, number, number?];
export type CandleSeries = { '60'?: CandleRow[]; '300'?: CandleRow[] };

const INTERVALS = ['60', '300'] as const;

/** `full` with `live`'s bars folded in. Neither input is modified. */
export function mergeLiveCandles<T extends CandleSeries>(full: T | null | undefined,
                                                         live: CandleSeries | null | undefined): T {
  const out = { ...(full && !Array.isArray(full) ? full : {}) } as T;
  if (!live || Array.isArray(live)) return out;
  for (const interval of INTERVALS) {
    const bars = live[interval];
    if (!Array.isArray(bars) || !bars.length) continue;
    const rows = [...(Array.isArray(out[interval]) ? out[interval]! : [])];
    for (const bar of bars) {
      if (!Array.isArray(bar)) continue;
      const at = rows.findIndex((row) => row[0] === bar[0]);
      if (at >= 0) rows[at] = bar;
      else if (!rows.length || rows[rows.length - 1][0] < bar[0]) rows.push(bar);
      else {
        // An older bucket than the newest: keep the series in time order.
        rows.push(bar);
        rows.sort((a, b) => a[0] - b[0]);
      }
    }
    (out as CandleSeries)[interval] = rows;
  }
  return out;
}

export interface ShardedTransport {
  /** A published key as JSON, or null when absent (HTML at 200 counts as absent). */
  read<T>(process: string, key: string): Promise<T | null>;
  executionAt?(process: string, timestamp: number): Promise<{
    slot: number; reply: unknown; message: Record<string, unknown> | null;
  } | null>;
  send<T>(process: string, tags: Array<{ name: string; value: string }>,
    options?: ShardedSendOptions): Promise<T>;
}

/**
 * `deliveryOptions.confirm` is the verdict on a write's outbox: a published
 * read that is true once the downstream effect exists. Every write here that
 * moves tokens to or from a wallet carries one, because the node never answers
 * the push of a chain that ends at a wallet, and waiting on it held every
 * deposit and withdrawal for the whole delivery window after it had landed.
 */
export interface ShardedSendOptions {
  requiredOutbox?: boolean;
  onSent?: (sent: { slot: number; id?: string | null }) => void;
  deliveryOptions?: { confirm?: () => Promise<boolean> };
}

export type Side = 'buy' | 'sell';
/**
 * `deadlineMs`: how long after signing the order may still run. The pair refuses
 * it past that, with a recorded result. Omitted: the conservative default.
 * `null` or 0: no deadline, the order runs however late its funds arrive.
 */
export interface OrderOptions {
  tif?: string; stp?: string; expiresIn?: number; deadlineMs?: number | null;
  /** Called once the order's one message is signed and scheduled: what is left is the node's. */
  onSent?: () => void;
}

export const DEFAULT_ORDER_DEADLINE_MS = 120_000;

/** The absolute scheduler-time deadline to sign, or undefined for none. */
export function orderDeadline(options: OrderOptions, now = Date.now()): string | undefined {
  const window = options.deadlineMs === undefined ? DEFAULT_ORDER_DEADLINE_MS : options.deadlineMs;
  return window ? String(Math.floor(now + window)) : undefined;
}

export interface PairEntry { id: string; process: string; base: string; quote: string }
interface PairInfo {
  OrderResults?: boolean;
  Pair: string; Market: string; Base: string; Quote: string; Status: string;
  Tick: number; Lot: number; MinValue: number; MinBase?: number; MaxPrice: number; MaxQuantity: number;
  TakerBps: number; BandBps: number; CreationCost: number; Paused: boolean;
  /** Where the pair's Arweave history goes (contracts/pair.lua `History.view`); absent when off. */
  History?: { Process: string; Signer?: string; Seq?: number; Every: number; MaxAge: number; Schema: string };
}
/** One pair's Arweave history, for `fetchHistory` (history.ts). */
export interface PairHistorySource {
  pair: string; market: string; sink: string; signer: string; seq: number;
}
interface VaultInfo {
  Name: string; Funding: 'token' | 'game'; Game?: string; Sealed: boolean;
  Paused: boolean; PauseScope: string;
  Assets: Record<string, { id: string; name: string; kind: 'token' | 'game'; process?: string;
    root?: string; settlements?: string[]; ticker?: string; denomination?: string;
    ledgers?: Record<string, unknown> }>;
  /** A token vault's payout stream per asset (vault.lua `payoutStream`). */
  Payouts?: Record<string, { next: string; pending: string[]; open: boolean }>;
}
export interface OrderResult {
  requestId: string; orderId?: string; quantity: number; remaining: number;
  filled: number; open: boolean; error?: string; at: number;
}
interface Row {
  account?: string; free?: Record<string, string>; orders?: Order[]; fills?: Fill[];
  orderResults?: OrderResult[];
  lp?: Partial<Record<LpStrategy, LpPosition>>;
}

/** The supported strategy vaults: one of each per pair. ORDERBOOK.md §17. */
export type LpStrategy = 'amm' | 'active' | 'grid' | 'flex';
export const LP_STRATEGIES: readonly LpStrategy[] = ['amm', 'active', 'grid', 'flex'];
/**
 * Vaults that take either token or both and pay out either or both: the part
 * out of the vault's ratio is the holder's own IOC on the book, no worse than
 * 2% off the 30-minute mark (or `limit`), then everything moves in kind.
 */
export const LP_FLEX: Partial<Record<LpStrategy, true>> = { flex: true };
/** One vault as its pair publishes it in `pairlp`. Amounts are atoms. */
export interface LpVaultView {
  status: 'quoting' | 'one-sided' | 'idle' | 'paused';
  totalShares: string; holders: number; base: string; quote: string;
  locked: string; lockedBase: string; lockedQuote: string;
  burned: string; burnedBase: string; burnedQuote: string;
  nextUnlock?: string; lastUnlock?: string;
  netBase: string; netQuote: string;
  spacingBps: number; anchor?: string; low?: string; high?: string;
  orders: number; skipped: number; budget: string;
  /** Scheduler ms of the last requote. */
  refreshedAt?: string;
  /** Scheduler ms when a crank is next due; absent when nothing is. */
  dueAt?: string;
  mark?: string; markSamples?: number; guardLow?: string; guardHigh?: string;
  guardedLevels?: number;
  /** What it rests, `[price, lots]` nearest first (pairs upgraded from 2026-12-01). */
  asks?: Array<[number, number]>; bids?: Array<[number, number]>;
  fillCount?: string; baseVolume?: string; quoteVolume?: string;
}
/** timestamp, mark, base, quote, total shares; then, on newer points, lifetime fills, base and quote volume */
export type LpPerformancePoint = [string, string, string, string, string, ...string[]];
export interface LpStrategyPerformance { inception: LpPerformancePoint; daily: LpPerformancePoint[] }
export interface LpPerformanceHistory {
  version: number; lot: string;
  strategies: Partial<Record<LpStrategy, LpStrategyPerformance>>;
}
/** A holder's position in one vault, from their row in the pair's `balances-<n>`. */
export interface LpPosition {
  shares: string; free: string; base: string; quote: string;
  locks?: Array<{ shares: string; untilAt: string }>;
  /** Cost basis: what these shares cost in each asset and in quote then, and their share-weighted deposit time. */
  costBase?: string; costQuote?: string; costValue?: string; since?: string;
}
export interface Order {
  id: string; market: string; item: string; side: Side; price: number; quantity: number;
  remaining: number; lot: number; createdAt: number; expiresAt: number;
}
export interface Fill {
  id: string; market: string; item: string; price: number; quantity: number; fee: number;
  buyer: string; seller: string; takerSide: Side; filledAt: number;
  buyOrder?: string; sellOrder?: string;
}
export interface OrderExecution extends Order {
  filled: number; gross: string; fee: string; fillCount: number; filledAt: number;
  open: boolean; requestId?: string;
  /** The placing message's own (signed) id and its slot on the pair, when the record named one. */
  message?: string; slot?: number;
}

/**
 * A scheduled message's own id: the key of its one real signature commitment
 * (`type` or `alg`, never hmac). None, or more than one, is no id: a wrong
 * message in a link is worse than no link.
 */
export function signedMessageId(message: Record<string, unknown> | null | undefined): string | undefined {
  const commitments = message?.commitments;
  if (!commitments || typeof commitments !== 'object') return undefined;
  const signed = Object.entries(commitments as Record<string, { type?: unknown; alg?: unknown }>)
    .filter(([id, c]) => /^[A-Za-z0-9_-]{43}$/.test(id) && c && typeof c === 'object'
      && /^(rsa-pss|ed25519|secp256k1|ecdsa)/i.test(String(c.type ?? c.alg ?? '')));
  return signed.length === 1 ? signed[0][0] : undefined;
}

/** Summarise an exact order result, never the account's truncated fill preview. */
export function orderExecution(reply: unknown, account: string, pair: string, orderId: string): OrderExecution | null {
  const raw = reply as { results?: Array<{ result?: unknown }>; landed?: { then?: Array<{ result?: unknown }> } } | null;
  const candidates = [...(raw?.results ?? []), ...(raw?.landed?.then ?? [])];
  for (const candidate of candidates) {
    const result = candidate.result as { order?: Order & { account?: string }; fills?: Fill[]; open?: boolean } | undefined;
    const order = result?.order;
    if (!order || order.account !== account || order.id !== orderId) continue;
    const fills = result?.fills ?? [];
    const filled = fills.reduce((sum, fill) => sum + fill.quantity, 0);
    return { ...order, id: `${pair}${SEPARATOR}${order.id}`, filled, open: result?.open === true,
      gross: fills.reduce((sum, fill) => sum + big(fill.price) * big(fill.quantity), 0n).toString(),
      fee: fills.reduce((sum, fill) => sum + big(fill.fee), 0n).toString(),
      fillCount: fills.length, filledAt: Math.max(order.createdAt, ...fills.map(fill => fill.filledAt)) };
  }
  return null;
}
export interface ShardedPosition {
  account: string;
  /** Free per asset, summed over the vault and every pair. */
  free: Record<string, string>;
  /** Where that free balance actually is: asset -> location -> amount. */
  locations: Record<string, Record<string, string>>;
  orders: Order[];
  fills: Fill[];
  /** Strategy vault shares, by market id; absent when the account holds none. */
  lp?: Record<string, Partial<Record<LpStrategy, LpPosition>>>;
}

/**
 * An order the browser handed to the venue straight out of the wallet: a
 * token Transfer to the vault that names the pair (`X-Pair`) and carries the
 * order (`X-Then`). It lands a few hops after the signature, so the reply
 * cannot say what happened; `baseline` is the pair row as it stood before,
 * and `settlePending` compares a fresh row against it.
 */
export interface PendingTrade {
  pair: string; market: string; asset: string;
  requestId?: string;
  /** Atoms taken from the wallet, and from elsewhere in the venue. */
  fromWallet: string; fromVenue: string;
  /** Atoms that have to land on the pair before the order can run there. */
  arriving: string;
  signatures: number;
  baseline: { orders: string[]; fills: string[]; free: string };
  startedAt: number;
  /**
   * The message that was signed, and the slot the scheduler gave it. Its
   * receivers drop duplicates (a vault keys a deposit on the token's own
   * reference; a pair keys a transfer on its link number), so if the order
   * never lands, re-pushing this slot is safe and is exactly the signed intent.
   */
  origin?: { process: string; slot: number; message?: string };
  /**
   * Every place the chain lands on its way, with what arrives there and what
   * was free there before it was signed. A stop that refuses to pass the funds
   * on keeps them, so its free balance shows up as at least the sum of the two.
   */
  stops?: Array<{ at: string; arriving: string; free: string }>;
  /** A withdrawal: paid once the wallet holds `amount` more `token` than `before`. */
  payout?: { token: string; before: string; amount: string };
}
export type PendingOutcome =
  | { state: 'pending' }
  | { state: 'placed' | 'filled' | 'partial' | 'cancelled'; orderId?: string;
      filled?: number; quantity?: number; remaining?: number; open?: boolean }
  | { state: 'unconfirmed' }
  | { state: 'refused'; reason?: string }
  | { state: 'stopped'; at: string; market?: string }
  | { state: 'withdrawn' };

/** A location is `vault` or a pair id. */
const VAULT = 'vault';
/**
 * Per-account published state is FOLDED into bucket keys (folded-keys.mjs; the
 * vault's and a pair's count grows with their accounts, published as `buckets`):
 * the vault's `balances-<n>` (address -> free map), a pair's `balances-<n>`
 * (address -> account row) and `fills-<n>` (address -> fill ring), and Rune's
 * and the berries' `balances-<n>` (address -> atoms).
 */
import { readFolded } from '../folded-keys.mjs';
import { readHeldAtoms } from '../game/token-placement.mjs';
export {
  foldedBucket, foldedKey, foldGeometry, FOLDS_KEY, pairBalanceKey, pairFillsKey, readFolded, tokenBalanceKey,
  vaultBalanceKey,
} from '../folded-keys.mjs';
/** Order ids are only unique inside one pair, so ours carry the pair id. */
const SEPARATOR = '~';
/**
 * A wallet's atoms of a token, in whichever layout the token publishes them
 * (token-placement.mjs `readHeldAtoms`, probed): `balances-<n>` buckets for
 * the lua-patch tokens (Rune, the berries, RNG, WIN, Rugless launches) and
 * PUSD, and the one `balances` map for an upstream lua@5.3a token (YAP, a
 * stranger's). A folded token publishes every bucket from its
 * first slot, so its bucket answers before its checkpoint-only map is reached.
 * null when no layout answers with an integer.
 */
export async function readTokenAtoms(
  client: { readState(key: string): Promise<string | null>; readJSON<T>(key: string): Promise<T | null> },
  address: string,
): Promise<string | null> {
  return (await readHeldAtoms('probe', (key: string) => client.readState(key), address)).atoms;
}
/** How long a remembered account row stands in for a re-read. */
const ROW_MAX_AGE_MS = 30_000;

const tags = (values: Record<string, string>) =>
  Object.entries(values).map(([name, value]) => ({ name, value }));
const big = (value: unknown) => {
  try { return BigInt(String(value ?? '0')); } catch { return 0n; }
};
/**
 * How long a remembered QUIET pair row stands: no resting orders and no LP, so
 * nobody but the account itself can change it -- free funds move only on the
 * account's own writes, and each write re-reads what it touched. Re-reading
 * every pair holding a few funds at the 30 s age was most of a trader's reads,
 * and at 2,700 wallets ~60 reads/s on every pair (2026-11-30).
 */
const EMPTY_ROW_MAX_AGE_MS = 5 * 60_000;
const isQuietRow = (row: Row) => !row.orders?.length
  && !(row.lp && !Array.isArray(row.lp) && Object.keys(row.lp).length);
const unwrap = <T>(value: T): T => {
  const error = (value as { error?: unknown } | null)?.error;
  if (error) throw new Error(String(error));
  return value;
};
let sequence = 0;
const actionId = (kind: string) => `${kind}-${Date.now().toString(36)}-${(++sequence).toString(36)}`;

/** An order-book result with its order and fill ids made unique across pairs. */
function withPairIds(pair: string, result: Record<string, unknown> | undefined) {
  if (!result) return result;
  const order = result.order as { id?: string } | undefined;
  const fills = result.fills as Array<{ id?: string }> | undefined;
  return {
    ...result,
    ...(order?.id ? { order: { ...order, id: `${pair}${SEPARATOR}${order.id}` } } : {}),
    ...(Array.isArray(fills) ? { fills: fills.map((f) => ({ ...f, id: `${pair}${SEPARATOR}${f.id}` })) } : {}),
  };
}

export function splitOrderId(id: string): { pair: string; order: string } {
  const at = id.indexOf(SEPARATOR);
  if (at <= 0) throw new Error(`Order id ${id} does not name its pair`);
  return { pair: id.slice(0, at), order: id.slice(at + 1) };
}

/** Is this process a vault? Cached per process: it cannot change. */
const vaultCache = new Map<string, Promise<boolean>>();
export function isVault(transport: ShardedTransport, process: string): Promise<boolean> {
  let known = vaultCache.get(process);
  if (!known) {
    // A FAILED read is not an answer: forget it and let the caller retry,
    // or one slow read would pin a vault as a legacy venue for the session.
    known = transport.read<VaultInfo>(process, 'vaultinfo')
      .then((info) => Boolean(info && typeof info === 'object' && 'Funding' in info))
      .catch((error) => { vaultCache.delete(process); throw error; });
    vaultCache.set(process, known);
  }
  return known;
}

/**
 * The route that gets `amount` of `asset` to `destination` and then runs
 * `final` there: a nested batch, first message to the first source.
 *
 * Pure, so it can be tested without a network. `held` is location -> free.
 * Returns null when the destination already holds enough (send `final`
 * straight there), or throws when the account does not hold enough anywhere.
 */
export function planRoute(
  held: Record<string, bigint>, asset: string, amount: bigint,
  destination: string, final: unknown[],
): { first: string; ops: unknown[] } | null {
  const already = held[destination] ?? 0n;
  if (already >= amount) return null;
  let short = amount - already;
  const sources = Object.entries(held)
    .filter(([where, n]) => where !== destination && n > 0n)
    .sort((a, b) => (a[1] === b[1] ? a[0].localeCompare(b[0]) : a[1] > b[1] ? -1 : 1));
  const picked: Array<[string, bigint]> = [];
  for (const [where, n] of sources) {
    if (short <= 0n) break;
    const take = n < short ? n : short;
    picked.push([where, take]);
    short -= take;
  }
  if (short > 0n) {
    const total = Object.values(held).reduce((sum, n) => sum + n, 0n);
    throw new Error(`You hold ${total} free ${asset}; ${amount} is needed`);
  }
  // Build from the destination backwards: each hop carries everything picked
  // up so far, and the last hop runs `final` where it lands.
  let then: unknown[] = final;
  let target = destination;
  let carried = picked.reduce((sum, [, n]) => sum + n, 0n);
  for (let i = picked.length - 1; i >= 0; i -= 1) {
    const [where, take] = picked[i];
    const move = { op: 'move', asset, quantity: carried.toString(), to: target, then };
    carried -= take;
    if (i === 0) return { first: where, ops: [move] };
    then = [move];
    target = where;
  }
  return null;
}

/**
 * The one-signature route for a wallet deposit that the venue has to top up.
 * The Transfer carries it in `X-Pair` (the first stop) and `X-Then` (the rest).
 * Every pair holding some is a stop, and each passes on what it received plus
 * what it holds, until the destination runs `final`. No process is visited
 * twice (the contracts refuse it), so there is no length limit beyond that.
 *
 * Funds AT the vault go without `X-Pair`: a bare `X-Then` runs at the vault,
 * whose first move carries the deposit and its own balance together.
 */
export function planWalletRoute(
  held: Record<string, bigint>, asset: string, deposit: bigint,
  destination: string, final: unknown[],
): { pair?: string; then: unknown[] } {
  const stops = Object.entries(held)
    .filter(([where, n]) => where !== destination && where !== VAULT && n > 0n)
    .sort((a, b) => (a[1] === b[1] ? a[0].localeCompare(b[0]) : a[1] > b[1] ? -1 : 1));
  const atVault = held[VAULT] ?? 0n;
  let then: unknown[] = final;
  let target = destination;
  let carried = stops.reduce((sum, [, n]) => sum + n, deposit + atVault);
  for (let i = stops.length - 1; i >= 0; i -= 1) {
    const [where, take] = stops[i];
    then = [{ op: 'move', asset, quantity: carried.toString(), to: target, then }];
    carried -= take;
    target = where;
  }
  if (atVault > 0n) {
    return { then: [{ op: 'move', asset, quantity: carried.toString(), to: target, then }] };
  }
  return { pair: target, then };
}

/** Every location a planned route moves funds into, in order. */
function routeStops(ops: unknown[]): string[] {
  const out: string[] = [];
  let step = ops;
  while (Array.isArray(step) && step.length) {
    const move = step[0] as { op?: string; to?: string; then?: unknown[] };
    if (move?.op !== 'move' || typeof move.to !== 'string') break;
    out.push(move.to);
    step = move.then ?? [];
  }
  return out;
}

/** Every move in a planned route: where it lands and how much it carries. */
export function routeLandings(ops: unknown[]): Array<{ at: string; quantity: string }> {
  const out: Array<{ at: string; quantity: string }> = [];
  let step = ops;
  while (Array.isArray(step) && step.length) {
    const move = step[0] as { op?: string; to?: string; quantity?: string; then?: unknown[] };
    if (move?.op !== 'move' || typeof move.to !== 'string') break;
    out.push({ at: move.to, quantity: String(move.quantity) });
    step = move.then ?? [];
  }
  return out;
}

const freeOf = (row: Row | undefined, asset: string) =>
  big(row?.free && !Array.isArray(row.free) ? row.free[asset] : 0);

/**
 * Where has a chain got to? Pure, over fresh rows of its destination and
 * stops. The destination's own verdict first; then any stop still holding
 * what it was sent means the chain stopped THERE, and the funds are free.
 */
export function settleRoute(pending: PendingTrade, rows: Map<string, Row>): PendingOutcome {
  if (!pending.payout) {
    const there = settlePending(pending, rows.get(pending.pair));
    if (there.state !== 'pending') return there;
  }
  for (const stop of pending.stops ?? []) {
    const row = rows.get(stop.at);
    if (row && freeOf(row, pending.asset) >= big(stop.free) + big(stop.arriving)) {
      return { state: 'stopped', at: stop.at };
    }
  }
  return { state: 'pending' };
}

/** Atoms as a human amount, e.g. 1500000 at 6 decimals -> "1.5". */
function human(atoms: bigint, decimals: number): string {
  if (!decimals) return atoms.toString();
  const scale = 10n ** BigInt(decimals);
  const fraction = (atoms % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${atoms / scale}${fraction ? `.${fraction}` : ''}`;
}

/**
 * Has a wallet order landed? Pure: the pair row before and after. A new order
 * id or fill id means it rests or traded; the deposit sitting free on the
 * pair with neither means the funds arrived and the order was refused.
 */
export function settlePending(pending: PendingTrade, row: Row | undefined): PendingOutcome {
  if (!row) return { state: 'pending' };
  if (pending.requestId) {
    const result = row.orderResults?.find((r) => r.requestId === pending.requestId);
    if (!result) return { state: 'pending' };
    if (result.error) return { state: 'refused', reason: result.error };
    return {
      state: result.filled > 0 ? (result.filled === result.quantity ? 'filled' : 'partial')
        : result.open ? 'placed' : 'cancelled',
      ...(result.orderId ? { orderId: `${pending.pair}${SEPARATOR}${result.orderId}` } : {}),
      filled: result.filled, quantity: result.quantity, remaining: result.remaining, open: result.open,
    };
  }
  const orders = new Set(pending.baseline.orders);
  const fills = new Set(pending.baseline.fills);
  const order = (row.orders ?? []).find((o) => !orders.has(o.id));
  if (order) return { state: 'placed', orderId: `${pending.pair}${SEPARATOR}${order.id}` };
  // Old saved requests have no receipt id. An unrelated fill cannot prove
  // this order traded, much less that its whole quantity filled.
  if ((row.fills ?? []).some((f) => !fills.has(f.id))) return { state: 'unconfirmed' };
  const free = big(row.free && !Array.isArray(row.free) ? row.free[pending.asset] : 0);
  if (free >= big(pending.baseline.free) + big(pending.arriving ?? pending.fromWallet)) {
    return { state: 'refused' };
  }
  return { state: 'pending' };
}

export class ShardedVenue {
  private executionsByAccount = new Map<string, Map<string, OrderExecution>>();
  private executionReads = new Map<string, Promise<void>>();
  /**
   * Candidates already answered (found, or definitively absent), by
   * `address:id`: never searched again. `known` is trimmed to ten, and a trimmed
   * row whose fill was still on the position used to be re-searched -- about
   * 47 reads each -- on every call.
   */
  private executionsSettled = new Set<string>();
  private pairCache?: { at: number; pairs: Record<string, PairEntry> };
  private pairsInFlight?: Promise<Record<string, PairEntry>>;
  private infoCache?: { at: number; infos: Record<string, PairInfo> };
  private infoInFlight?: Promise<Record<string, PairInfo>>;
  /** address -> location -> the last account row read there. */
  private rows = new Map<string, Map<string, { row: Row; at: number; seq: number }>>();
  private readSeq = 0;
  private readonly transport: ShardedTransport;
  /** A token balance in the wallet, in atoms. Absent: never fund from the wallet. */
  private readonly walletBalance?: (tokenProcess: string, address: string) => Promise<bigint>;
  readonly vault: string;

  constructor(transport: ShardedTransport, vault: string, options: {
    walletBalance?: (tokenProcess: string, address: string) => Promise<bigint>;
  } = {}) {
    this.transport = transport;
    this.vault = vault;
    this.walletBalance = options.walletBalance;
  }

  private async readOr<T>(process: string, key: string, fallback: T): Promise<T> {
    try { return (await this.transport.read<T>(process, key)) ?? fallback; }
    catch { return fallback; }
  }

  /**
   * The registry. Re-read every 30 s; pairs are added, never re-pointed.
   *
   * A failed or empty read is THROWN, never cached: caching it made every
   * market vanish for 30 s after one slow read ("this venue has no open
   * market"), and a caller that sees an error keeps loading and retries.
   * Concurrent callers share one in-flight read.
   */
  async pairs(): Promise<Record<string, PairEntry>> {
    if (this.pairCache && Date.now() - this.pairCache.at < 30_000) return this.pairCache.pairs;
    if (!this.pairsInFlight) {
      this.pairsInFlight = (async () => {
        const listed = await this.transport.read<Record<string, Omit<PairEntry, 'id'>>>(this.vault, 'vaultpairs');
        const pairs: Record<string, PairEntry> = {};
        for (const [id, row] of Object.entries(listed && !Array.isArray(listed) ? listed : {})) {
          if (row && typeof row.process === 'string') pairs[id] = { id, ...row };
        }
        if (!Object.keys(pairs).length) throw new Error('The vault has not published its markets yet');
        this.pairCache = { at: Date.now(), pairs };
        return pairs;
      })().finally(() => { this.pairsInFlight = undefined; });
    }
    return this.pairsInFlight;
  }

  private async pairFor(item: string): Promise<PairEntry> {
    const pairs = await this.pairs();
    const found = pairs[item] ?? Object.values(pairs).find((pair) =>
      pair.base === item || `${pair.base}/${pair.quote}` === item);
    if (!found) throw new Error(`No market for ${item}`);
    return found;
  }

  /** One read per pair (or per pair of `markets`), keyed by market id. */
  private async perMarket<T>(key: string, markets?: readonly string[]): Promise<Record<string, T>> {
    const out: Record<string, T> = {};
    await Promise.all(Object.values(await this.pairs())
      .filter((pair) => !markets || markets.includes(`${pair.base}/${pair.quote}`)).map(async (pair) => {
      const value = await this.readOr<T | null>(pair.process, key, null);
      if (value !== null) out[`${pair.base}/${pair.quote}`] = value;
    }));
    // Every pair publishes each of these keys from its first message, so an
    // empty answer is a failed read, not an empty venue -- say so rather than
    // hand the screen a book with no markets in it.
    if (!Object.keys(out).length) throw new Error(`No pair answered ${key} yet`);
    return out;
  }

  async info() {
    const info = await this.transport.read<VaultInfo>(this.vault, 'vaultinfo');
    if (!info) throw new Error('The vault has not published its info yet');
    const markets: Record<string, { id: string; base: string; quote: string; status: string }> = {};
    for (const [id, row] of Object.entries(await this.markets())) {
      markets[id] = { id, base: row.base, quote: row.quote, status: row.status };
    }
    return {
      Name: info.Name, Mode: 'external' as const,
      Sealed: info.Sealed, Paused: info.Paused,
      WithdrawalsOpen: !info.Paused || info.PauseScope !== 'all',
      Assets: info.Assets, Markets: markets,
    };
  }

  /**
   * Every pair's `pairinfo`, on the same 30 s clock as the registry. `place`
   * and `amend` read it for the lot on every order, and uncached that was one
   * read per pair before each signature -- 12,434 of them in 13 minutes on the
   * live node, 61% of them the same URL in the same second. Only a COMPLETE
   * answer is kept: a pair that failed to answer would otherwise be missing
   * for 30 s and its orders priced with the default lot.
   */
  private async pairInfos(): Promise<Record<string, PairInfo>> {
    if (this.infoCache && Date.now() - this.infoCache.at < 30_000) return this.infoCache.infos;
    if (!this.infoInFlight) {
      this.infoInFlight = (async () => {
        const count = Object.keys(await this.pairs()).length;
        const infos = await this.perMarket<PairInfo>('pairinfo');
        if (Object.keys(infos).length === count) this.infoCache = { at: Date.now(), infos };
        return infos;
      })().finally(() => { this.infoInFlight = undefined; });
    }
    return this.infoInFlight;
  }

  async markets() {
    const infos = await this.pairInfos();
    const out: Record<string, {
      id: string; base: string; quote: string; tick: number; lot: number; minValue: number; minBase: number;
      maxPrice: number; maxQuantity: number; takerBps: number; bandBps: number;
      creationCost: number; status: string;
    }> = {};
    for (const [id, row] of Object.entries(infos)) {
      out[id] = {
        id, base: row.Base, quote: row.Quote, tick: Number(row.Tick), lot: Number(row.Lot),
        minValue: Number(row.MinValue), minBase: Number(row.MinBase) || 0, maxPrice: Number(row.MaxPrice),
        maxQuantity: Number(row.MaxQuantity), takerBps: Number(row.TakerBps),
        bandBps: Number(row.BandBps), creationCost: Number(row.CreationCost) || 0,
        status: row.Status,
      };
    }
    return out;
  }

  /** Every pair whose history goes to a sink under a known signer, by market id. */
  async historySources(): Promise<Record<string, PairHistorySource>> {
    const out: Record<string, PairHistorySource> = {};
    for (const [market, row] of Object.entries(await this.pairInfos())) {
      const h = row.History;
      if (!h?.Process || !h.Signer) continue;
      out[market] = { pair: row.Pair, market, sink: h.Process, signer: h.Signer, seq: Number(h.Seq) || 0 };
    }
    return out;
  }

  book<T>(markets?: readonly string[]) { return this.perMarket<T>('pairbook', markets); }
  tape<T>(markets?: readonly string[]) { return this.perMarket<T>('pairtape', markets); }
  /** `paircandles` with each pair's `paircandles-live` bar folded in (candles.ts). */
  async candles<T>(markets?: readonly string[]) {
    const [full, live] = await Promise.all([
      this.perMarket<CandleSeries>('paircandles', markets).catch(() => ({} as Record<string, CandleSeries>)),
      this.perMarket<CandleSeries>('paircandles-live', markets).catch(() => ({} as Record<string, CandleSeries>)),
    ]);
    const out: Record<string, T> = {};
    for (const market of new Set([...Object.keys(full), ...Object.keys(live)])) {
      out[market] = mergeLiveCandles(full[market], live[market]) as unknown as T;
    }
    return out;
  }

  /**
   * The account's whole fill ring at every pair, from its `fills-<n>` bucket.
   * Its `balances-<n>` row carries only the five newest; a pair rewrites the
   * ring (25) only in a slot that adds to it, and this read is what a fresh
   * device or a gap in the TradeCache needs. Ids are prefixed by pair, as on
   * a position.
   */
  async accountFills(address: string): Promise<Fill[]> {
    const pairs = await this.pairs();
    const out: Fill[] = [];
    await Promise.all(Object.entries(pairs).map(async ([where, pair]) => {
      const rows = await readFolded((key: string) => this.readOr<unknown>(pair.process, key, null),
        'fills-', address);
      if (!Array.isArray(rows)) return;
      for (const fill of rows) out.push({ ...fill, id: `${where}${SEPARATOR}${fill.id}` });
    }));
    return out.sort((a, b) => b.filledAt - a.filledAt);
  }

  /**
   * Each pair's fill ring, for chart backfill. A pair publishes it address-free
   * as `pairhistory` rows `[seconds, price, quantity, takerBought]`; one
   * deployed before that key existed is read from its `pairstate` checkpoint.
   * Rows carry only what a chart uses: no id, fee or counterparties.
   */
  async historyFills(): Promise<Fill[]> {
    const out: Fill[] = [];
    await Promise.all(Object.values(await this.pairs()).map(async (pair) => {
      const rows = await this.readOr<unknown>(pair.process, 'pairhistory', null);
      if (Array.isArray(rows)) {
        const market = `${pair.base}/${pair.quote}`;
        for (const row of rows) {
          if (!Array.isArray(row)) continue;
          const [at, price, quantity, bought] = row.map(Number);
          out.push({
            id: '', market, item: pair.base, price, quantity, fee: 0, buyer: '', seller: '',
            takerSide: bought === 1 ? 'buy' : 'sell', filledAt: at * 1000,
          });
        }
        return;
      }
      const state = await this.readOr<{ book?: { fills?: Fill[] } } | null>(
        pair.process, 'pairstate', null);
      out.push(...(state?.book?.fills ?? []));
    }));
    return out;
  }

  /** Per-asset custody summed over the vault and every pair. */
  async supply() {
    const vault = await this.readOr<Record<string, { backing?: string; free?: string;
      scale?: string; inventory?: Record<string, string> }>>(this.vault, 'vaultsupply', {});
    const pairs = await this.perMarket<Record<string, Record<string, string>>>('pairsupply');
    const out: Record<string, { free: string; escrow: string; locked: string; held: string;
      fees: string; scale: string; backingHeld: string; inventory?: Record<string, string> }> = {};
    for (const [asset, row] of Object.entries(vault)) {
      let free = big(row.free); let escrow = 0n; let locked = 0n; let fees = 0n;
      for (const supply of Object.values(pairs)) {
        const at = supply?.[asset];
        if (!at) continue;
        free += big(at.free); escrow += big(at.escrow); locked += big(at.locked); fees += big(at.fees);
      }
      const scale = big(row.scale) || 1n;
      out[asset] = {
        free: free.toString(), escrow: escrow.toString(), locked: locked.toString(),
        held: (free + escrow + locked).toString(), fees: fees.toString(),
        scale: scale.toString(), backingHeld: (big(row.backing) / scale).toString(),
        ...(row.inventory ? { inventory: row.inventory } : {}),
      };
    }
    return out;
  }

  /**
   * Read the account's row at these locations (its entry in the vault's or
   * the pair's `balances-<n>` bucket) and
   * remember each answer. Every other read of a position builds on these.
   */
  private async readRows(address: string, locations: string[],
                         pairs: Record<string, PairEntry>): Promise<Map<string, Row>> {
    let known = this.rows.get(address);
    if (!known) this.rows.set(address, known = new Map());
    const cache = known;
    await Promise.all([...new Set(locations)].map(async (where) => {
      // Numbered at the START, so a slow read that began before a write can
      // never replace the row that write's own re-read already stored.
      const seq = ++this.readSeq;
      let row: Row;
      try {
        if (where === VAULT) {
          const process = this.processOf(where, pairs);
          const free = await readFolded((key: string) => this.transport.read<unknown>(process, key),
            'balances-', address) as Record<string, string> | null | undefined;
          row = { account: address, vault: true, free: free ?? {} } as Row;
        } else {
          const process = this.processOf(where, pairs);
          row = (await readFolded((key: string) => this.transport.read<unknown>(process, key),
            'balances-', address) as Row | null | undefined) ?? {};
        }
      } catch {
        // A failed read is not an empty account: keep what was there, and
        // leave a never-read location unread so the next call tries again.
        return;
      }
      const held = cache.get(where);
      if (!held || held.seq < seq) cache.set(where, { row, at: Date.now(), seq });
    }));
    return new Map([...cache].map(([where, entry]) => [where, entry.row]));
  }

  /**
   * The position from the rows this instance holds, reading only the
   * locations in `fresh` plus any it has never read. A write changes the
   * locations it touched and nothing else, so re-reading every location after
   * every order was six reads (vault + five pairs) where one or two answer.
   */
  private async summed(address: string, fresh: string[]): Promise<ShardedPosition> {
    const pairs = await this.pairs();
    const all = [VAULT, ...Object.keys(pairs)];
    const known = this.rows.get(address);
    const oldest = Date.now() - ROW_MAX_AGE_MS;
    const oldestEmpty = Date.now() - EMPTY_ROW_MAX_AGE_MS;
    // A remembered row is good for 30 s. Other people fill and expire this
    // account's resting orders, and a caller that trades continuously would
    // otherwise never see those at pairs it is not trading on. A pair row
    // with nothing in it holds nothing anyone else can change.
    const rows = await this.readRows(address, all.filter((where) => {
      const entry = known?.get(where);
      return fresh.includes(where) || !entry
        || entry.at < (where !== VAULT && isQuietRow(entry.row) ? oldestEmpty : oldest);
    }), pairs);
    if (all.some((where) => !rows.has(where))) {
      throw new Error('Some venue balances and orders could not be read. Try refreshing.');
    }
    const locations: Record<string, Record<string, string>> = {};
    const free: Record<string, bigint> = {};
    const orders: Order[] = [];
    const fills: Fill[] = [];
    const lp: Record<string, Partial<Record<LpStrategy, LpPosition>>> = {};
    for (const where of all) {
      const row = rows.get(where) ?? {};
      for (const [asset, amount] of Object.entries(row.free && !Array.isArray(row.free) ? row.free : {})) {
        if (big(amount) <= 0n) continue;
        (locations[asset] ??= {})[where] = String(amount);
        free[asset] = (free[asset] ?? 0n) + big(amount);
      }
      if (where === VAULT) continue;
      if (row.lp && !Array.isArray(row.lp) && pairs[where]) lp[`${pairs[where].base}/${pairs[where].quote}`] = row.lp;
      for (const order of row.orders ?? []) orders.push({ ...order, id: `${where}${SEPARATOR}${order.id}` });
      for (const fill of row.fills ?? []) fills.push({ ...fill, id: `${where}${SEPARATOR}${fill.id}` });
    }
    fills.sort((a, b) => b.filledAt - a.filledAt);
    return {
      account: address, locations, orders, fills,
      ...(Object.keys(lp).length ? { lp } : {}),
      free: Object.fromEntries(Object.entries(free).map(([asset, n]) => [asset, n.toString()])),
    };
  }

  /**
   * Everything the account holds: the vault and every pair row holding
   * something read fresh, an empty pair row re-read on its own age (summed).
   */
  async position(address: string): Promise<ShardedPosition> {
    const known = this.rows.get(address);
    // The vault row goes by its 30 s age like any other: it moves on the account's own writes, which
    // re-read what they touch. Forced on every call it was a read per wallet per position read.
    return this.summed(address, [...Object.keys(await this.pairs()).filter((where) => {
      const entry = known?.get(where);
      return !entry || !isQuietRow(entry.row);
    })]);
  }

  private held(position: ShardedPosition, asset: string): Record<string, bigint> {
    const out: Record<string, bigint> = {};
    for (const [where, amount] of Object.entries(position.locations[asset] ?? {})) out[where] = big(amount);
    return out;
  }

  private processOf(location: string, pairs: Record<string, PairEntry>) {
    if (location === VAULT) return this.vault;
    const pair = pairs[location];
    if (!pair) throw new Error(`Unknown location ${location}`);
    return pair.process;
  }

  /**
   * A contract reply in the single venue's shape, plus the account summed over
   * every location -- a pair's own `account` only knows that pair, and a
   * caller that cached it would forget the rest of the player's funds.
   */
  private async shaped<T>(address: string | undefined, raw: unknown,
                          extra: (first: Record<string, unknown> | undefined) => Record<string, unknown>,
                          touched: string[]) {
    const reply = unwrap(raw as { results?: Array<{ op?: string; result?: Record<string, unknown> }> });
    const first = reply?.results?.[0]?.result;
    // The write has landed: a failed re-read leaves the position out of this
    // reply for the caller to refresh, never turns the landed write into an error.
    const account = address ? await this.summed(address, touched).catch(() => undefined) : undefined;
    const fields = extra(first);
    const fills = (fields.order as { fills?: Fill[] } | undefined)?.fills;
    if (account && Array.isArray(fills)) {
      account.fills = [...new Map([...account.fills, ...fills].map((fill) => [fill.id, fill])).values()]
        .sort((a, b) => b.filledAt - a.filledAt).slice(0, 10);
    }
    return { ...(reply as object), ...fields, ...(account ? { account } : {}) } as unknown as T;
  }

  /**
   * Send `final` to `destination`, first gathering `amount` of `asset` there.
   * `routed` says the funds had to move: the step then runs one hop later, at
   * the destination, and its result is not in this reply.
   */
  private async routed<T>(
    address: string, asset: string, amount: bigint, destination: string,
    final: Record<string, unknown>, direct: Record<string, string>,
    extra: (first: Record<string, unknown> | undefined) => Record<string, unknown>,
    onSent?: () => void,
  ): Promise<T> {
    const pairs = await this.pairs();
    const entry = pairs[destination];
    const requestId = entry ? actionId('order-result') : undefined;
    if (requestId) { final.requestId = requestId; direct.RequestId = requestId; }
    // The destination and the vault first: that is where the funds almost
    // always are, and the other pairs are read only when those two fall short.
    // Only what was just read counts: a remembered row at another pair may
    // have been filled since, and a route that moves funds it no longer
    // holds is refused.
    const near = this.held(await this.summed(address, [destination, VAULT]), asset);
    let held: Record<string, bigint> = {};
    for (const where of [destination, VAULT]) if (near[where]) held[where] = near[where];
    if (Object.values(held).reduce((sum, n) => sum + n, 0n) < amount) {
      held = this.held(await this.position(address), asset);
    }
    const inVenue = Object.values(held).reduce((sum, n) => sum + n, 0n);
    if (destination !== VAULT && inVenue < amount && this.walletBalance) {
      return this.fromWallet(address, asset, amount, destination, final, held, onSent) as Promise<T>;
    }
    const route = planRoute(held, asset, amount, destination, [final]);
    // A withdrawal is paid once the wallet holds the amount more.
    const meta = destination === VAULT ? (await this.assets())[asset] : undefined;
    // Paid where the withdrawal pays: the ledger it names, else the asset's token.
    const chosenLedger = typeof final.ledger === 'string' && final.ledger ? final.ledger : undefined;
    const token = meta?.kind === 'token' ? chosenLedger ?? meta.process : undefined;
    const walletBefore = token && this.walletBalance
      ? await this.walletBalance(token, address).catch(() => null) : null;
    const payout = token && walletBefore !== null
      ? { token, before: walletBefore.toString(), amount: amount.toString() } : undefined;
    if (!route) {
      const withdraw = direct.Action === 'Withdraw';
      return this.shaped<T>(address, await this.transport.send(this.processOf(destination, pairs),
        tags(direct), {
          requiredOutbox: withdraw,
          ...(onSent ? { onSent: () => onSent() } : {}),
          ...(withdraw && payout ? { deliveryOptions: { confirm: this.paid(address, payout) } } : {}),
        }), extra, [destination]);
    }
    // The order runs a hop or more later, where the funds land; track it
    // exactly like a wallet order so the funds never simply vanish from view.
    const before = (await this.readRows(address, [destination], pairs)).get(destination) ?? {};
    const arriving = amount - (held[destination] ?? 0n);
    // A withdrawal's last stop is the vault, which pays out from there.
    const landings = routeLandings(route.ops).filter((l) => l.at !== destination || destination === VAULT);
    const stops = await this.stopsOf(address, landings, asset, pairs);
    const baseline = {
      orders: (before.orders ?? []).map((o) => o.id),
      fills: (before.fills ?? []).map((f) => f.id),
      free: String(before.free && !Array.isArray(before.free) ? before.free[asset] ?? '0' : '0'),
    };
    const pending: PendingTrade | undefined = entry ? {
      pair: destination, market: `${entry.base}/${entry.quote}`, asset,
      requestId,
      fromWallet: '0', fromVenue: arriving.toString(), arriving: arriving.toString(), signatures: 1,
      baseline, stops, startedAt: Date.now(),
    } : payout ? {
      pair: VAULT, market: '', asset,
      fromWallet: '0', fromVenue: amount.toString(), arriving: amount.toString(), signatures: 1,
      baseline, stops, startedAt: Date.now(), payout,
    } : undefined;
    const first = this.processOf(route.first, pairs);
    let raw: unknown;
    try {
      raw = await this.transport.send(first, tags({
        Action: 'Batch', Ops: JSON.stringify(route.ops), ActionId: actionId('route'),
      }), {
        requiredOutbox: true,
        onSent: ({ slot, id }) => {
          if (pending) pending.origin = { process: first, slot, ...(id ? { message: id } : {}) };
          onSent?.();
        },
        ...(pending ? { deliveryOptions: { confirm: this.landed(address, pending) } } : {}),
      });
    } catch (error) {
      if (!pending?.origin) throw error;
    }
    return this.shaped<T>(address, raw,
    () => ({ routed: true, route: route.ops, ...(pending ? { pending } : {}) }),
    [route.first, ...routeStops(route.ops)]);
  }

  /** Recover complete recent taker orders from their already-computed replies. */
  async executions(address: string, position: { fills: Fill[]; orders?: Order[] }): Promise<OrderExecution[]> {
    if (!this.transport.executionAt) return [];
    const pairs = await this.pairs();
    const known = this.executionsByAccount.get(address) ?? new Map<string, OrderExecution>();
    this.executionsByAccount.set(address, known);
    const candidates = new Map<string, { pair: string; order: string; at: number }>();
    for (const order of position.orders ?? []) {
      const id = splitOrderId(order.id);
      if (pairs[id.pair] && !known.has(order.id) && !this.executionsSettled.has(`${address}:${order.id}`)) {
        candidates.set(order.id, { pair: id.pair, order: id.order, at: order.createdAt });
      }
    }
    for (const fill of position.fills) {
      const actor = fill.takerSide === 'sell' ? fill.seller : fill.buyer;
      const order = fill.takerSide === 'sell' ? fill.sellOrder : fill.buyOrder;
      const pair = fill.id.split(SEPARATOR)[0];
      const id = `${pair}${SEPARATOR}${order}`;
      if (actor === address && order && pairs[pair] && !known.has(id) && !this.executionsSettled.has(`${address}:${id}`)) {
        candidates.set(id, { pair, order, at: fill.filledAt });
      }
    }
    for (const [id, candidate] of candidates) {
      const key = `${address}:${id}`;
      let reading = this.executionReads.get(key);
      if (!reading) {
        reading = (async () => {
          const record = await this.transport.executionAt!(pairs[candidate.pair].process, candidate.at);
          if (!record) { this.executionsSettled.add(key); return; }
          const execution = orderExecution(record.reply, address, candidate.pair, candidate.order);
          if (!execution) { this.executionsSettled.add(key); return; }
          const message = record.message ?? {};
          const request = message.requestid ?? message.RequestId;
          let requestId = typeof request === 'string' ? request : undefined;
          try {
            const raw = message.then ?? message.Then;
            const ops = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (Array.isArray(ops) && ops.length === 1 && typeof ops[0]?.requestId === 'string') {
              requestId = ops[0].requestId;
            }
          } catch { /* The result is still valid history without a submission id. */ }
          // A push from another process is not what the account signed: no id rather than its.
          const pushed = message['from-process'] ?? message['From-Process'];
          const signedId = pushed ? undefined : signedMessageId(message);
          known.set(id, { ...execution, requestId, ...(signedId ? { message: signedId, slot: record.slot } : {}) });
          // The record is the placement's reply, so a re-read never changes it.
          this.executionsSettled.add(key);
          if (known.size > 10) {
            const oldest = [...known.values()].sort((a, b) => a.filledAt - b.filledAt)[0];
            known.delete(oldest.id);
          }
        })().finally(() => this.executionReads.delete(key));
        this.executionReads.set(key, reading);
      }
      // One unreadable candidate must not cost the account every other one.
      await reading.catch(() => undefined);
    }
    return [...known.values()].sort((a, b) => b.filledAt - a.filledAt);
  }

  /**
   * The venue alone cannot fund this step, so the wallet makes up the rest.
   *
   * Always one signature: a Transfer to the vault with `X-Pair` (the first
   * stop) and `X-Then` (the rest). When the wallet covers everything the pair
   * lacks, the first stop is the pair and the rest is the step. When the venue
   * has to top it up, the deposit is passed through every place that holds
   * some (`planWalletRoute`), each adding what it holds, so the step runs only
   * once all of it has arrived.
   *
   * Value is exactly-once; the step is best effort. If it is refused on
   * arrival the deposit stays free on the pair, which `settlePending` reports.
   */
  private async fromWallet(address: string, asset: string, amount: bigint, destination: string,
                           final: Record<string, unknown>, held: Record<string, bigint>, onSent?: () => void) {
    const pairs = await this.pairs();
    const meta = (await this.assets())[asset];
    const label = meta?.ticker || asset;
    const decimals = Number(meta?.denomination ?? 0) || 0;
    const inVenue = Object.values(held).reduce((sum, n) => sum + n, 0n);
    const token = meta?.kind === 'token' ? meta.process : undefined;
    const wallet = token ? await this.walletBalance!(token, address).catch(() => 0n) : 0n;
    if (!token || inVenue + wallet < amount) {
      throw new Error(`Not enough ${label}: ${human(inVenue, decimals)} in the venue`
        + (token ? ` and ${human(wallet, decimals)} in your wallet` : '')
        + `; ${human(amount, decimals)} is needed.`);
    }
    const atPair = held[destination] ?? 0n;
    let fromWallet = amount - atPair;
    let route: { pair?: string; then: unknown[] } = { pair: destination, then: [final] };
    if (wallet < fromWallet) {
      fromWallet = amount - inVenue;
      route = planWalletRoute(held, asset, fromWallet, destination, [final]);
    }
    const before = (await this.readRows(address, [destination], pairs)).get(destination) ?? {};
    const pair = pairs[destination];
    // The deposit lands at the vault first, then wherever the route takes it.
    const landings = [{ at: VAULT, quantity: fromWallet.toString() },
      ...(route.pair && route.pair !== destination ? [{ at: route.pair, quantity: fromWallet.toString() }] : []),
      ...routeLandings(route.then)].filter((l) => l.at !== destination);
    const stops = await this.stopsOf(address, landings, asset, pairs);
    const pending: PendingTrade = {
      pair: destination, market: `${pair.base}/${pair.quote}`, asset,
      ...(typeof final.requestId === 'string' ? { requestId: final.requestId } : {}),
      fromWallet: fromWallet.toString(), fromVenue: (amount - fromWallet).toString(), signatures: 1,
      arriving: (amount - atPair).toString(), stops,
      baseline: {
        orders: (before.orders ?? []).map((o) => o.id),
        fills: (before.fills ?? []).map((f) => f.id),
        free: String(before.free && !Array.isArray(before.free) ? before.free[asset] ?? '0' : '0'),
      },
      startedAt: Date.now(),
    };
    let reply: unknown;
    try {
      reply = await this.transport.send(token, tags({
        Action: 'Transfer', Recipient: this.vault, Quantity: fromWallet.toString(),
        ...(route.pair ? { 'X-Pair': route.pair } : {}), 'X-Then': JSON.stringify(route.then),
      }), {
        requiredOutbox: true,
        onSent: ({ slot, id }) => { pending.origin = { process: token, slot, ...(id ? { message: id } : {}) }; onSent?.(); },
        deliveryOptions: { confirm: this.landed(address, pending) },
      });
    } catch (error) {
      // Scheduled but not confirmed delivered: the funds are on their way or
      // stuck in flight, and either way this is now a pending order to watch
      // and heal -- not a failure the trader should sign again.
      if (!pending.origin) throw error;
    }
    unwrap(reply);
    return { routed: true, pending, account: await this.summed(address, []).catch(() => undefined) };
  }

  /** Each landing's free balance before anything is signed: the baseline a stop is judged by. */
  private async stopsOf(address: string, landings: Array<{ at: string; quantity: string }>,
                        asset: string, pairs: Record<string, PairEntry>) {
    const rows = await this.readRows(address, landings.map((l) => l.at), pairs);
    return landings.map(({ at, quantity }) =>
      ({ at, arriving: quantity, free: freeOf(rows.get(at), asset).toString() }));
  }

  /**
   * The delivery verdict for the write that started `pending`: true once it
   * has landed anywhere (a result at the pair, funds at a stop, or the payout
   * in the wallet). Reads published rows only, never the order history.
   */
  private landed(address: string, pending: PendingTrade): () => Promise<boolean> {
    return async () => {
      const pairs = await this.pairs();
      const places = [...(pending.payout ? [] : [pending.pair]), ...(pending.stops ?? []).map((s) => s.at)];
      if (places.every((where) => where === VAULT || pairs[where])
          && settleRoute(pending, await this.readRows(address, places, pairs)).state !== 'pending') return true;
      return pending.payout ? this.paid(address, pending.payout)() : false;
    };
  }

  /** True once the wallet holds `amount` more `token` than `before`. */
  private paid(address: string, payout: NonNullable<PendingTrade['payout']>): () => Promise<boolean> {
    return async () => {
      const now = this.walletBalance ? await this.walletBalance(payout.token, address).catch(() => null) : null;
      return now !== null && now >= big(payout.before) + big(payout.amount);
    };
  }

  /** Has this chain landed yet? One read of its destination and each stop. */
  async pendingOutcome(address: string, pending: PendingTrade): Promise<PendingOutcome> {
    const pairs = await this.pairs();
    const places = [...(pending.payout ? [] : [pending.pair]), ...(pending.stops ?? []).map((s) => s.at)];
    if (places.some((where) => where !== VAULT && !pairs[where])) return { state: 'pending' };
    const outcome = settleRoute(pending, await this.readRows(address, places, pairs));
    if (pending.requestId && (outcome.state === 'pending' || outcome.state === 'unconfirmed')) {
      const executions = await this.executions(address, await this.summed(address, []));
      const execution = executions.find(row => row.requestId === pending.requestId);
      if (execution) return {
        state: execution.filled === execution.quantity ? 'filled' : execution.filled > 0 ? 'partial'
          : execution.open ? 'placed' : 'cancelled',
        orderId: execution.id, filled: execution.filled, quantity: execution.quantity,
        remaining: execution.remaining, open: execution.open,
      };
    }
    if (outcome.state === 'stopped') {
      const at = pairs[outcome.at];
      return at ? { ...outcome, market: `${at.base}/${at.quote}` } : outcome;
    }
    if (outcome.state === 'pending' && pending.payout && await this.paid(address, pending.payout)()) {
      return { state: 'withdrawn' };
    }
    return outcome;
  }

  // -- Strategy vaults (ORDERBOOK.md §17) -------------------------------------

  /**
   * Every pair's vaults, by market id. A pair with none yet answers `{}`; a
   * pair whose read FAILED is left out, so a caller keeps what it last showed
   * instead of drawing a funded vault as empty.
   */
  async lpVaults(markets?: readonly string[]): Promise<Record<string, Partial<Record<LpStrategy, LpVaultView>>>> {
    const out: Record<string, Partial<Record<LpStrategy, LpVaultView>>> = {};
    const wanted = markets ? new Set(markets) : null;
    const pairs = Object.values(await this.pairs()).filter((pair) => !wanted || wanted.has(`${pair.base}/${pair.quote}`));
    await Promise.all(pairs.map(async (pair) => {
      let value: Record<string, LpVaultView> | null;
      try { value = await this.transport.read<Record<string, LpVaultView>>(pair.process, 'pairlp'); }
      catch { return; }
      out[`${pair.base}/${pair.quote}`] = value && !Array.isArray(value) ? value : {};
    }));
    return out;
  }

  /** Bounded daily history for one selected market. */
  async lpPerformance(item: string): Promise<LpPerformanceHistory | null> {
    const pair = await this.pairFor(item);
    return this.readOr<LpPerformanceHistory | null>(pair.process, 'pairlpperformance', null);
  }

  /** This account's vault positions, by market id. */
  async lpPositions(address: string): Promise<Record<string, Partial<Record<LpStrategy, LpPosition>>>> {
    const pairs = await this.pairs();
    const rows = await this.readRows(address, Object.keys(pairs), pairs);
    const out: Record<string, Partial<Record<LpStrategy, LpPosition>>> = {};
    for (const pair of Object.values(pairs)) {
      const lp = rows.get(pair.id)?.lp;
      if (lp && !Array.isArray(lp)) out[`${pair.base}/${pair.quote}`] = lp;
    }
    return out;
  }

  /**
   * Deposit into a vault. The contract takes these as MAXIMA and uses only
   * what the vault's ratio needs. Both assets have to be free on the pair:
   * what is short there is moved from the vault in the same signature, the
   * deposit riding on the last move. If it is refused on arrival the funds
   * stay free on the pair and a second deposit goes straight there.
   *
   * What the venue cannot cover comes from the wallet (`gather`): a token
   * Transfer to the vault whose `X-Then` makes the moves and the deposit, so
   * one asset short is still one signature. Two assets short are two: the
   * first only lands, and the second goes once it has. `onProgress` names
   * the signature being asked for.
   */
  async lpDeposit<T>(address: string, item: string, strategy: LpStrategy, base: bigint, quote: bigint,
                     options: { lockFor?: number; burn?: boolean; price?: bigint; limit?: bigint;
                       onProgress?: (text: string) => void } = {}): Promise<T> {
    const pair = await this.pairFor(item);
    const lock = options.lockFor && options.lockFor > 0 ? String(Math.floor(options.lockFor)) : undefined;
    const price = options.price && options.price > 0n ? options.price.toString() : undefined;
    const limit = options.limit && options.limit > 0n ? options.limit.toString() : undefined;
    const step: Record<string, unknown> = {
      op: 'lpdeposit', vault: strategy, base: base.toString(), quote: quote.toString(),
      ...(lock ? { lockFor: lock } : {}), ...(options.burn ? { burn: 'true' } : {}),
      ...(price ? { price } : {}), ...(limit ? { limit } : {}),
    };
    const { moves, wallet } = await this.gather(address, pair, [[pair.base, base], [pair.quote, quote]]);
    if (!moves.length) {
      return this.shaped<T>(address, await this.transport.send(pair.process, tags({
        Action: 'LP.Deposit', Vault: strategy, Base: base.toString(), Quote: quote.toString(),
        ActionId: actionId('lp'), ...(lock ? { LockFor: lock } : {}), ...(options.burn ? { Burn: 'true' } : {}),
        ...(price ? { Price: price } : {}), ...(limit ? { Limit: limit } : {}),
      })), () => ({}), [pair.id]);
    }
    moves[moves.length - 1].then = [step];
    if (wallet.length) return this.fromWalletThen<T>(address, wallet, moves, options.onProgress);
    return this.shaped<T>(address, await this.transport.send(this.vault, tags({
      Action: 'Batch', Ops: JSON.stringify(moves), ActionId: actionId('lp-route'),
    }), { requiredOutbox: true }), () => ({ routed: true }), [pair.id, VAULT]);
  }

  /**
   * The moves that bring `wants` to `pair` from the venue vault, and the
   * wallet transfers that top the vault up where it is short. Refuses only
   * when the wallet is short too, saying by how much.
   */
  private async gather(address: string, pair: PairEntry, wants: Array<[string, bigint]>) {
    const position = await this.summed(address, [pair.id, VAULT]);
    const assets = await this.assets();
    const moves: Array<Record<string, unknown>> = [];
    const wallet: Array<{ asset: string; token: string; amount: bigint }> = [];
    const missing: string[] = [];
    for (const [asset, amount] of wants) {
      const held = this.held(position, asset);
      const short = amount - (held[pair.id] ?? 0n);
      if (short <= 0n) continue;
      const fromWallet = short - (held[VAULT] ?? 0n);
      if (fromWallet > 0n) {
        const meta = assets[asset];
        const token = meta?.kind === 'token' ? meta.process : undefined;
        const have = token && this.walletBalance ? await this.walletBalance(token, address).catch(() => 0n) : 0n;
        if (!token || have < fromWallet) {
          missing.push(`${human(fromWallet - have, Number(meta?.denomination ?? 0) || 0)} ${meta?.ticker || asset}`);
          continue;
        }
        wallet.push({ asset, token, amount: fromWallet });
      }
      moves.push({ op: 'move', asset, quantity: short.toString(), to: pair.id });
    }
    if (missing.length) throw new Error(`Not enough in your wallet: ${missing.join(' and ')} more is needed.`);
    return { moves, wallet };
  }

  /**
   * Wallet to vault, then `ops` at the vault as the depositor. Every transfer
   * but the last only lands; the last carries `ops` as its `X-Then`, once the
   * others are credited, so the moves never run ahead of their funds.
   */
  private async fromWalletThen<T>(address: string, legs: Array<{ asset: string; token: string; amount: bigint }>,
                                  ops: unknown[], onProgress?: (text: string) => void): Promise<T> {
    let reply: unknown;
    for (let i = 0; i < legs.length; i += 1) {
      const leg = legs[i];
      const last = i === legs.length - 1;
      onProgress?.(legs.length > 1 ? `Signing ${i + 1} of ${legs.length}…` : 'Signing…');
      const before = this.held(await this.summed(address, [VAULT]), leg.asset)[VAULT] ?? 0n;
      reply = await this.transport.send(leg.token, tags({
        Action: 'Transfer', Recipient: this.vault, Quantity: leg.amount.toString(),
        ...(last ? { 'X-Then': JSON.stringify(ops) } : {}),
      }), { requiredOutbox: true });
      unwrap(reply);
      if (!last) {
        onProgress?.('Waiting for the transfer…');
        const deadline = Date.now() + 120_000;
        for (;;) {
          const now = this.held(await this.summed(address, [VAULT]), leg.asset)[VAULT] ?? 0n;
          if (now >= before + leg.amount) break;
          if (Date.now() > deadline) throw new Error('The wallet transfer has not reached the venue yet; it will show on Balances.');
          await new Promise((done) => setTimeout(done, 2000));
        }
      }
    }
    return { routed: true, account: await this.summed(address, []).catch(() => undefined) } as T;
  }

  /**
   * Withdraw, lock or burn shares. All three act on unlocked shares only. A
   * flex vault's withdrawal pays `receive` (base, quote or both, in kind).
   */
  async lpShares<T>(address: string, item: string, strategy: LpStrategy,
                    action: 'withdraw' | 'lock' | 'burn', shares: bigint | 'all', lockFor?: number,
                    options: { receive?: 'base' | 'quote' | 'both'; limit?: bigint } = {}): Promise<T> {
    const pair = await this.pairFor(item);
    const verb = { withdraw: 'LP.Withdraw', lock: 'LP.Lock', burn: 'LP.Burn' }[action];
    const out = action === 'withdraw' && options.receive && options.receive !== 'both' ? options.receive : undefined;
    return this.shaped<T>(address, await this.transport.send(pair.process, tags({
      Action: verb, Vault: strategy, Shares: shares.toString(), ActionId: actionId('lp'),
      ...(action === 'lock' ? { LockFor: String(Math.floor(lockFor ?? 0)) } : {}),
      ...(out ? { Receive: out } : {}), ...(out && options.limit ? { Limit: options.limit.toString() } : {}),
    })), () => ({}), [pair.id]);
  }

  /**
   * Top up a vault's crank budget, in quote atoms. Anyone may; holders do not
   * own it. Quote short on the pair is moved from the vault first, in one
   * signature, the same way a deposit is.
   */
  async lpFund<T>(address: string, item: string, strategy: LpStrategy, quantity: bigint): Promise<T> {
    const pair = await this.pairFor(item);
    const { moves, wallet } = await this.gather(address, pair, [[pair.quote, quantity]]);
    if (!moves.length) {
      return this.shaped<T>(address, await this.transport.send(pair.process, tags({
        Action: 'LP.Fund', Vault: strategy, Quantity: quantity.toString(), ActionId: actionId('lp'),
      })), () => ({}), [pair.id]);
    }
    const ops = [{ ...moves[0], then: [{ op: 'lpfund', vault: strategy, quantity: quantity.toString() }] }];
    if (wallet.length) return this.fromWalletThen<T>(address, wallet, ops);
    return this.shaped<T>(address, await this.transport.send(this.vault, tags({
      Action: 'Batch', Ops: JSON.stringify(ops), ActionId: actionId('lp-route'),
    }), { requiredOutbox: true }), () => ({ routed: true }), [pair.id, VAULT]);
  }

  /**
   * Requote a vault. Pays the caller a bounty from the vault's crank budget
   * when it changed something and the vault's 60 s cooldown has passed.
   */
  async lpCrank<T>(address: string, item: string, strategy: LpStrategy): Promise<T> {
    const pair = await this.pairFor(item);
    return this.shaped<T>(address, await this.transport.send(pair.process, tags({
      Action: 'LP.Crank', Vault: strategy, ActionId: actionId('lp'),
    })), (first) => ({ crank: first }), [pair.id]);
  }

  /** The vault's asset list, on the registry's 30 s clock. */
  private assetCache?: { at: number; assets: VaultInfo['Assets'] };
  private async assets(): Promise<VaultInfo['Assets']> {
    if (this.assetCache && Date.now() - this.assetCache.at < 30_000) return this.assetCache.assets;
    const info = await this.transport.read<VaultInfo>(this.vault, 'vaultinfo');
    const assets = info?.Assets ?? {};
    this.assetCache = { at: Date.now(), assets };
    return assets;
  }

  /**
   * Place an order, moving the funds it needs to its pair first if they are
   * at the vault or another pair, or depositing a shortfall from the wallet
   * or game. Game deposits round up to whole units before routing the order.
   */
  async place<T>(address: string, side: Side, item: string, price: string | number,
                 quantity: string | number, options: OrderOptions = {}): Promise<T> {
    const pair = await this.pairFor(item);
    const market = (await this.markets())[`${pair.base}/${pair.quote}`];
    const qty = big(quantity);
    const lot = big(market?.lot ?? 1) || 1n;
    let asset = pair.base;
    let need = qty * lot;
    if (side === 'buy') {
      // The escrow, plus the most a taking buy could owe in fees, plus the
      // flat creation cost -- the same check `placeOrder` makes up front.
      const notional = big(price) * qty;
      const bps = big(market?.takerBps ?? 0);
      asset = pair.quote;
      need = notional + (notional * bps + 9999n) / 10000n + big(market?.creationCost ?? 0);
    }
    const deadline = orderDeadline(options);
    const order: Record<string, string> = {
      side, price: String(price), quantity: String(quantity),
      ...(options.tif ? { tif: options.tif } : {}),
      ...(options.stp ? { stp: options.stp } : {}),
      ...(options.expiresIn ? { expiresIn: String(Math.floor(options.expiresIn)) } : {}),
      ...(deadline ? { deadline } : {}),
    };
    return this.routed<T>(address, asset, need, pair.id, { op: 'place', ...order }, {
      Action: 'Order.Place', Side: side, Price: String(price), Quantity: String(quantity),
      ActionId: actionId('order'),
      ...(options.tif ? { Tif: options.tif } : {}),
      ...(options.stp ? { Stp: options.stp } : {}),
      ...(options.expiresIn ? { ExpiresIn: String(Math.floor(options.expiresIn)) } : {}),
      ...(deadline ? { Deadline: deadline } : {}),
    }, (first) => ({ order: withPairIds(pair.id, first) }), options.onSent);
  }

  /**
   * Amend an order. Growing it needs more escrow on its pair; when that is at
   * the vault or another pair, one batch moves the difference there and runs
   * the amend on arrival -- the same routing `place` does.
   */
  async amend<T>(orderId: string, changes: { price?: string | number; quantity?: string | number },
                 options: OrderOptions = {}, address?: string): Promise<T> {
    const { pair, order } = splitOrderId(orderId);
    const pairs = await this.pairs();
    const deadline = orderDeadline(options);
    const direct: Record<string, string> = {
      Action: 'Order.Amend', OrderId: order, ActionId: actionId('amend'),
      ...(changes.price !== undefined ? { Price: String(changes.price) } : {}),
      ...(changes.quantity !== undefined ? { Quantity: String(changes.quantity) } : {}),
      ...(options.tif ? { Tif: options.tif } : {}),
      ...(options.stp ? { Stp: options.stp } : {}),
      ...(deadline ? { Deadline: deadline } : {}),
    };
    const extra = (first: Record<string, unknown> | undefined) => ({ order: withPairIds(pair, first) });
    // The order lives on its own pair, so that is the only row to read.
    const resting = address && pairs[pair]
      ? (await this.readRows(address, [pair], pairs)).get(pair)?.orders?.find((row) => row.id === order)
      : undefined;
    const entry = pairs[pair];
    if (!address || !resting || !entry) {
      return this.shaped<T>(address, await this.transport.send(this.processOf(pair, pairs), tags(direct)),
        extra, [pair]);
    }
    const market = (await this.markets())[`${entry.base}/${entry.quote}`];
    const price = big(changes.price ?? resting.price);
    const quantity = big(changes.quantity ?? resting.remaining);
    const remaining = big(resting.remaining);
    let asset = entry.base;
    let need = (quantity > remaining ? quantity - remaining : 0n) * (big(resting.lot ?? 1) || 1n);
    if (resting.side === 'buy') {
      const before = big(resting.price) * remaining;
      const after = price * quantity;
      asset = entry.quote;
      need = (after > before ? after - before : 0n)
        + (after * big(market?.takerBps ?? 0) + 9999n) / 10000n;
    }
    if (need === 0n) {
      return this.shaped<T>(address, await this.transport.send(this.processOf(pair, pairs), tags(direct)),
        extra, [pair]);
    }
    const step: Record<string, string> = {
      op: 'amend', order,
      ...(changes.price !== undefined ? { price: String(changes.price) } : {}),
      ...(changes.quantity !== undefined ? { quantity: String(changes.quantity) } : {}),
      ...(options.tif ? { tif: options.tif } : {}),
      ...(options.stp ? { stp: options.stp } : {}),
      ...(deadline ? { deadline } : {}),
    };
    // What the pair already holds free counts toward it; `routed` tops it up.
    return this.routed<T>(address, asset, need, pair, step, direct, extra);
  }

  async cancel<T>(orderId: string, address?: string): Promise<T> {
    const { pair, order } = splitOrderId(orderId);
    const pairs = await this.pairs();
    return this.shaped<T>(address, await this.transport.send(this.processOf(pair, pairs), tags({
      Action: 'Order.Cancel', OrderId: order, ActionId: actionId('cancel'),
    })), (first) => ({ cancelled: first }), [pair]);
  }

  /** One message per pair that has orders open; each is its own signature. */
  async cancelAll<T>(address: string, item?: string): Promise<T> {
    const pairs = await this.pairs();
    const targets = item ? [(await this.pairFor(item)).id]
      : [...new Set((await this.position(address)).orders.map((o) => splitOrderId(o.id).pair))];
    const cancelledIds: string[] = [];
    for (const id of targets) {
      const reply = unwrap(await this.transport.send<{ results?: Array<{
        result?: { cancelledIds?: string[] } }> }>(this.processOf(id, pairs), tags({
        Action: 'Order.CancelAll', ActionId: actionId('cancel-all'),
      })));
      for (const row of reply?.results?.[0]?.result?.cancelledIds ?? []) {
        cancelledIds.push(`${id}${SEPARATOR}${row}`);
      }
    }
    return { cancelled: { cancelledIds }, account: await this.summed(address, targets) } as unknown as T;
  }

  /** Housekeeping, on every pair: anyone may call it, nobody is paid to. */
  /** `pairIds` sweeps only those pairs: one signed message each, so name the ones holding expired orders. */
  async maintain<T>(limit = 25, pairIds?: string[]): Promise<T> {
    let expired = 0;
    const pairs = await this.pairs();
    const due = pairIds ? pairIds.filter((id) => pairs[id]).map((id) => pairs[id]) : Object.values(pairs);
    for (const pair of due) {
      const reply = unwrap(await this.transport.send<{ expired?: number }>(pair.process, tags({
        Action: 'Order.Maintain', Limit: String(Math.max(1, Math.floor(limit))),
      })));
      expired += Number(reply?.expired ?? 0) || 0;
    }
    return { expired } as unknown as T;
  }

  /**
   * Out of the venue, gathering from wherever the balance is. One signature.
   *
   * None at all while the asset's payout stream is full: the vault refuses
   * every withdrawal of it until its oldest payout settles, and a ROUTED one
   * is not even refused back -- its funds move to the vault and stop there.
   * The published stream says so for free (11-16: 256 routed withdrawals
   * stopped at the vault that way, each read as a 70 s timeout).
   */
  async withdraw<T>(address: string, asset: string, quantity: string | number, ledger?: string): Promise<T> {
    const closed = await this.payoutClosed(asset);
    if (closed) throw new Error(closed);
    return this.routed<T>(address, asset, big(quantity), VAULT,
      { op: 'withdraw', asset, quantity: String(quantity), ...(ledger ? { ledger } : {}) },
      { Action: 'Withdraw', Asset: asset, Quantity: String(quantity), ...(ledger ? { Ledger: ledger } : {}) },
      (first) => ({ withdrawal: first?.withdrawal
        ? { id: String(first.withdrawal), status: 'pending' } : undefined }));
  }

  /** The vault's own refusal while `asset`'s payout stream is full, else null. One free read. */
  private async payoutClosed(asset: string): Promise<string | null> {
    const info = await this.transport.read<VaultInfo>(this.vault, 'vaultinfo').catch(() => null);
    const stream = info?.Payouts?.[asset];
    if (!stream || stream.open !== false) return null;
    const oldest = Array.isArray(stream.pending) && stream.pending.length ? stream.pending[0] : '?';
    return `Token payout stream is waiting for sequence ${oldest}; resend pending withdrawals before creating another`;
  }

  /**
   * Token vault only: Transfer to the vault. Naming a market sends the deposit
   * straight on to that pair in the vault's same slot.
   */
  async depositToken<T>(address: string, tokenProcess: string, quantity: string | number, item?: string,
    onSent?: (sent: { slot: number; id?: string | null }) => void): Promise<T> {
    const pair = item ? await this.pairFor(item) : null;
    // Delivered once the deposit is free where it was sent: the vault, or the pair it names.
    const asset = Object.entries(await this.assets()).find(([, a]) => a.process === tokenProcess
      || Boolean(a.ledgers && typeof a.ledgers === 'object' && tokenProcess in a.ledgers))?.[0];
    const at = pair ? pair.id : VAULT;
    const pairs = await this.pairs();
    const before = asset ? freeOf((await this.readRows(address, [at], pairs)).get(at), asset) : 0n;
    const confirm = async () => asset !== undefined
      && freeOf((await this.readRows(address, [at], pairs)).get(at), asset) >= before + big(quantity);
    return this.transport.send<T>(tokenProcess, tags({
      Action: 'Transfer', Recipient: this.vault, Quantity: String(quantity),
      ...(pair ? { 'X-Pair': pair.id } : {}),
    }), { requiredOutbox: true, onSent, ...(asset ? { deliveryOptions: { confirm } } : {}) });
  }
}

export type WindDownStep = 'begin' | 'drain' | 'reconcile' | 'pay' | 'abort';
/** The vault's published `vaultdrain`: the wind-down, or `idle` when there is none. */
export interface VaultDrain {
  phase: 'idle' | 'draining' | 'drained' | 'reconciled' | 'paying' | 'done';
  sequence: number;
  round?: number;
  treasury?: string;
  pairs?: { total: number; reported: number; clean: number };
  orders?: number;
  swept?: Record<string, string>;
  paid?: Record<string, string>;
  refunded?: Record<string, string>;
  toTreasury?: Record<string, string>;
  dust?: Record<string, string>;
  pending?: number;
  pages?: number;
  reconcile?: { ok: boolean; problems?: string[]; walked?: number };
}

/**
 * Owner controls for one vault and every pair it registered. Each call is one
 * owner-signed message to the vault; the vault fans out to its pairs. A
 * wind-down step carries the next `Sequence`, so a retried step is answered
 * `unchanged` instead of running twice.
 */
export class VaultAdmin {
  private readonly transport: ShardedTransport;
  readonly vault: string;

  constructor(transport: ShardedTransport, vault: string) {
    this.transport = transport;
    this.vault = vault;
  }

  async info(): Promise<VaultInfo | null> {
    return this.transport.read<VaultInfo>(this.vault, 'vaultinfo');
  }

  async drain(): Promise<VaultDrain | null> {
    return this.transport.read<VaultDrain>(this.vault, 'vaultdrain');
  }

  async pauseAll<T>(scope: 'trading' | 'all' = 'trading', reason = 'emergency pause'): Promise<T> {
    return unwrap(await this.transport.send<T>(this.vault, tags({
      Action: 'Admin.PauseAll', Scope: scope, Reason: reason,
    }), { requiredOutbox: true }));
  }

  async resumeAll<T>(): Promise<T> {
    return unwrap(await this.transport.send<T>(this.vault, tags({ Action: 'Admin.ResumeAll' }),
      { requiredOutbox: true }));
  }

  /** `sequence` defaults to the published one plus one; pass the same number to retry. */
  async windDown<T>(step: WindDownStep, options: { sequence?: number; treasury?: string } = {}): Promise<T> {
    let sequence = options.sequence;
    if (sequence === undefined) {
      const drain = await this.drain();
      if (!drain && step !== 'begin') throw new Error('Wind-down status is unreadable');
      sequence = (drain?.sequence ?? 0) + 1;
    }
    return unwrap(await this.transport.send<T>(this.vault, tags({
      Action: 'Admin.WindDown', Step: step, Sequence: String(sequence),
      ...(options.treasury ? { Recipient: options.treasury } : {}),
    }), { requiredOutbox: step !== 'reconcile' }));
  }
}
