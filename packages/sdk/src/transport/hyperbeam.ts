/**
 * HyperBEAM transport.
 *
 * This is the only code that talks to the network. There is no
 * legacynet here and there cannot be: no MU, no CU, no `@permaweb/aoconnect`,
 * no `~genesis-wasm@1.0`. The old RuneRealm processes are gone and the stack
 * that served them is not coming back.
 *
 * Three things are genuinely different from the legacy client, and they shape
 * everything above this file:
 *
 *   1. A WRITE is an ANS-104 data item signed by the wallet's `signDataItem`,
 *      POSTed to `/<pid>~process@1.0/schedule`.
 *      A browser cannot produce HyperBEAM's httpsig signature — the wallet's
 *      signMessage is a double hash with the wrong salt length — so ANS-104 is
 *      the only option from a page. Conveniently it is exactly what
 *      `createDataItemSigner` was already producing.
 *
 *   2. A READ is a plain unsigned GET. There is no `dryrun`, no speculative
 *      execution, and no free handler invocation. Reads cost nothing and never
 *      prompt the wallet, but they only answer questions the process has
 *      published — see the bottom of `backend/native/game.lua`.
 *
 *   3. The reply to a write is NOT in the POST response; the message is
 *      computed asynchronously. The POST does return the SLOT it landed in,
 *      and a slot can be addressed directly:
 *
 *          /<pid>~process@1.0/compute&slot=<n>/results/output/data
 *
 *      so a reply is read back by its own slot. That matters: the process also
 *      publishes a single `results/output/data` reflecting whatever it computed
 *      most recently, and polling THAT hands you another player's reply the
 *      moment two people are online at once.
 *
 * In the SDK: signing, scheduling, slot correlation, reply reads,
 * outbox pushes and error shaping. Moved here from
 * products/runerealm-ui/src/lib/hyperbeam.ts, which now builds one instance
 * from its graph.json and wallet and re-exports it unchanged.
 *
 * Everything that holds state (the graph, the signer, timeouts, observers,
 * caches) lives inside `createHyperbeamTransport`, so two instances (two
 * graphs, two wallets) never share any of it. Error classes, constants and
 * types stay at module level, so `instanceof` holds across instances.
 */

import { createReadCoalescer } from '../../../rune-ao/src/lib/read-coalescer.mjs';
import { createLiveHeads, type LiveHeads } from '../../../rune-ao/src/lib/live-heads.mjs';
import {
  SLOT_RESULT_HEADERS, nodeDeliversOutboxes, parseSlotResult, pushVerdict, resultKeysHaveOutbox,
  shouldPushOutbox, slotResultPath,
} from '../../../rune-ao/src/lib/slot-result.mjs';
import {
  PUSH_SOCKET_CAP_MS, pushRequestInit, resolveTransportTimeouts,
} from '../../../rune-ao/src/lib/transport-timeouts.mjs';
import { AdmissionWaitAborted, isAdmissionRefusal, postAdmitted } from '../../../rune-ao/src/lib/admission.mjs';
// A 402 is p4 refusing the write for gas: never accepted, never re-sent blindly (gas.mjs).
import {
  announceGasRequired, gasRequiredFrom, isGasRefusal, parseGasRequired, prepareGasLimit,
} from '../../../rune-ao/src/lib/gas.mjs';
export { GAS_REQUIRED_EVENT, GasRequiredError, isGasRequired } from '../../../rune-ao/src/lib/gas.mjs';
// The slot-settle POLICY, shared byte-for-byte with `backend/native/hbclient.mjs`.
// A shape handled in one transport and not the other is the defect that cost a
// night of deploys; there is exactly one copy of it. See the file for the
// measurement behind it.
import { resetSettleObservations, settleHeadIfUseful } from '../../../rune-ao/src/lib/slot-settle.mjs';
import { pollWait } from '../../../rune-ao/src/lib/poll-wait.mjs';
import {
  processFor, shardMap,
} from '../../../rune-ao/src/lib/shard-route.mjs';

import type { ShardMap, ShardProcesses, TransportTimeouts } from '../helper-types.js';
export type { ShardMap, ShardProcesses, TransportTimeouts } from '../helper-types.js';

export type Tag = { name: string; value: string };

const AO_TAGS: Tag[] = [
  { name: 'data-protocol', value: 'ao' },
  { name: 'variant', value: 'ao.N.1' },
];

export class NetworkError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'NetworkError';
  }
}

/**
 * Scheduling reached a point where the node may have accepted the signed item.
 * Replaying that same item can schedule the action twice, so callers must
 * reconcile by id/state instead of retrying the write.
 */
export class AmbiguousWriteError extends NetworkError {
  readonly scheduledUnknown = true;

  constructor(message: string, status?: number, readonly cause?: unknown) {
    super(`${message} The message may already be scheduled; do not retry it.`, status);
    this.name = 'AmbiguousWriteError';
  }
}

/**
 * The node refused the write at its door (`hb-admission: busy`) for as long as
 * the write was willing to wait. The item was never accepted, so nothing was
 * scheduled and the action may be sent again. See `admission.mjs`.
 */
export class AdmissionRefusedError extends NetworkError {
  readonly refused = true;

  constructor(message: string) {
    super(`${message} The node did not accept the message; nothing was scheduled.`, 503);
    this.name = 'AdmissionRefusedError';
  }
}

/** A game write finished (or was durably accepted), but its required outbox did not. */
/**
 * The tool that repairs each outbox hop, keyed by the action that emits it.
 *
 * `OutboxDeliveryError` has always ended with "Do not retry the game action;
 * reconcile the downstream delivery instead." That advice was correct and, for
 * one of these paths, unfollowable: until 2026-09-20 there was no reconciler
 * for `Hunt.Begin`'s hop at all, so an automated caller was told to do
 * something that did not exist and a human was told to go and find out. An
 * instruction with no named tool is not an instruction.
 *
 * Every command here is idempotent against a delivery that lands late, because
 * on this node `delivery-failed` means UNCONFIRMED and not "did not happen" —
 * the battle fleet's equivalent hop has been observed landing ~10 minutes
 * after the client gave up. None of them replays the game action; they
 * re-deliver a message the authority has already produced exactly once.
 *
 * Node commands rather than npm scripts on purpose: this string is read by
 * whoever is holding the error, and it has to work from a checkout without
 * depending on a script name staying where it is.
 */
export const RECONCILERS: Readonly<Record<string, string>> = Object.freeze({
  'hunt.begin': 'node backend/native/reconcile-hunt-open.mjs --address <player> --apply',
  // The run's one final. The sweep names an unclosed run; the repair is a
  // signed `Hunt.RetrySettlement` to the worker, which the Hunt screen offers.
  'hunt.attack': 'node backend/native/reconcile-hunt-open.mjs --address <player> --apply',
  'hunt.capture': 'node backend/native/reconcile-hunt-open.mjs --address <player> --apply',
  'hunt.retrysettlement': 'node backend/native/reconcile-hunt-open.mjs --address <player> --apply',
  'hunt.end': 'node backend/native/reconcile-hunt-open.mjs --address <player> --apply',
  // Battle fleet v2: `Battle.Open` out of the game (Start, or a PvP pairing),
  // and the one `Battle.Fleet.Final` back from the worker.
  'battle.start': 'node backend/native/reconcile-battle-fleet.mjs --apply',
  'battle.matchmake': 'node backend/native/reconcile-battle-fleet.mjs --apply',
  'battle.accept': 'node backend/native/reconcile-battle-fleet.mjs --apply',
  'battle.retryopen': 'node backend/native/reconcile-battle-fleet.mjs --apply',
  'battle.attack': 'node backend/native/reconcile-battle-fleet.mjs --apply',
  'battle.forfeit': 'node backend/native/reconcile-battle-fleet.mjs --apply',
  'battle.retry': 'node backend/native/reconcile-battle-fleet.mjs --apply',
  'rune.withdraw': 'node backend/native/reconcile-rune-supply.mjs',
});

/** The repair for one action, or null when nothing in the repo repairs it. */
export function reconcilerFor(action: string | null | undefined): string | null {
  if (!action) return null;
  return RECONCILERS[action.toLowerCase()] ?? null;
}

export class OutboxDeliveryError extends NetworkError {
  readonly accepted = true;
  readonly durable = true;
  readonly slot: number;
  readonly action: string;
  readonly completed: boolean;
  /** The submitted slot returned an explicit handler error. */
  readonly handlerRejected: boolean;
  /**
   * What the push itself answered, and what the confirmation read concluded.
   *
   * Both are diagnostics, never a verdict — `pushStatus` is 500 on this node
   * for every SUCCESSFUL withdrawal (see `deliverSlot`), so a human reading
   * this error should reconcile against published state and not against the
   * code. `confirmed` is null when nothing could confirm and the status was all
   * there was to go on. (`status`, from `NetworkError`, stays unset here: this
   * error is not itself an HTTP failure.)
   */
  readonly pushStatus: number | null;
  readonly confirmed: boolean | null;
  /**
   * The node pushed to delivers outboxes itself and said it does not deliver
   * this process: it is scheduled on another node, which delivers it. Ask
   * that node (or read published state); this one can never answer.
   */
  readonly notDelivering: boolean;
  /** The command that repairs this hop, or null when nothing here does. */
  readonly reconcile: string | null;

  constructor({ slot, action, completed, handlerRejected = false, cause, pushStatus = null, confirmed = null, notDelivering = false }: {
    slot: number; action: string; completed: boolean; handlerRejected?: boolean; cause?: unknown;
    pushStatus?: number | null; confirmed?: boolean | null; notDelivering?: boolean;
  }) {
    const reconcile = reconcilerFor(action);
    super(
      `${action} ${completed ? 'completed' : 'was accepted'} at slot ${slot}, but its required `
      + `outbox delivery could not be confirmed`
      + (notDelivering ? ' (the node pushed to does not deliver this process; the node that schedules it does)' : '')
      + `. Do not retry the game action; reconcile `
      + 'the downstream delivery instead.'
      + (reconcile ? ` Reconcile with: ${reconcile}` : ''),
    );
    this.name = 'OutboxDeliveryError';
    this.slot = slot;
    this.action = action;
    this.completed = completed;
    this.handlerRejected = handlerRejected;
    this.pushStatus = pushStatus;
    this.confirmed = confirmed;
    this.notDelivering = notDelivering;
    this.reconcile = reconcile;
    if (cause !== undefined) (this as Error & { cause?: unknown }).cause = cause;
  }
}

/**
 * Whether a failed reply read is one this transport DECLINED to chase, rather
 * than one that failed.
 *
 * Two causes qualify, and they are the same situation from opposite ends.
 * `LateReplyError`: the head has moved so far past the slot that reading it
 * would make the node replay it on the process's only worker. `ReadTimeoutError`:
 * the pull ran out of its own budget while that worker was still grinding. In
 * both, the write is durable and the node has computed it or will; only the
 * observation is missing, and published state is where the outcome is. That is
 * exactly the case `game.ts` reconciles by polling `/now/player-<addr>` for the
 * activity stamp, so both must be marked `late` or a timeout is reported to a
 * player as a failure it is not.
 *
 * `readSlot` wraps its last error as `cause`, so this looks through a short
 * chain rather than only at the top.
 */
function unchasedReply(cause: unknown, depth = 3): boolean {
  if (cause === null || typeof cause !== 'object' || depth <= 0) return false;
  if (cause instanceof LateReplyError || cause instanceof ReadTimeoutError) return true;
  return unchasedReply((cause as { cause?: unknown }).cause, depth - 1);
}

/** The scheduler accepted this write, but its correlated reply was unavailable. */
export class AcceptedWriteError extends NetworkError {
  readonly accepted = true;
  readonly durable = true;
  readonly completed = null;
  readonly slot: number;
  readonly action: string | null;
  /**
   * True when the reply was not read because chasing it would have cost more
   * than it is worth: reading the slot would have made the node replay it
   * (`LateReplyError`), or the pull ran out of its budget while the node's worker
   * was still behind (`ReadTimeoutError`). The write is as durable as ever; its
   * outcome is to be taken from published state. See `unchasedReply`.
   */
  readonly late: boolean;

  constructor({ slot, action, cause }: { slot: number; action: string | null; cause?: unknown }) {
    super(
      `${action ?? 'The message'} was accepted durably at slot ${slot}, but its reply could not `
      + 'be read. Do not retry the action; reconcile the accepted slot or published state.',
    );
    this.name = 'AcceptedWriteError';
    this.slot = slot;
    this.action = action;
    this.late = unchasedReply(cause);
    if (cause !== undefined) (this as Error & { cause?: unknown }).cause = cause;
  }
}

/**
 * How far past a write's slot the process may already be before reading that
 * slot's reply stops being a cache hit and becomes a replay.
 *
 * Measured on the 2026-09-25 1,000-wallet run: a reply read up to 100 slots
 * behind the head cost what a live read costs (2-3 s p50), and one 101-500
 * behind cost 30 s p50 -- the node snapshots every 50 slots
 * (`process-snapshot-slots`), so an uncached past slot is rebuilt by replaying
 * from the snapshot before it, holding the process's one worker the whole
 * time and every push to that process waits behind it. Fifty keeps well
 * inside the cheap band.
 */
export const LATE_REPLY_SLOTS = 50;

/** The reply was skipped because the process had already moved well past it. */
export class LateReplyError extends NetworkError {
  readonly slot: number;
  readonly head: number;

  constructor(slot: number, head: number) {
    super(`Slot ${slot}'s reply was not read: the process is already at ${head}, `
      + 'and reading it now would replay it.');
    this.name = 'LateReplyError';
    this.slot = slot;
    this.head = head;
  }
}

// Wallet --------------------------------------------------------------------

/**
 * Only the permissions actually used. The old build asked for eleven, including
 * ENCRYPT, DECRYPT and ACCESS_ALL_ADDRESSES, none of which it ever called —
 * that is a scary consent dialog in exchange for nothing.
 */
// Reads ---------------------------------------------------------------------

const clean = (node: string) => node.replace(/\/$/, '');

/**
 * Which contract a process id is, for telemetry only.
 *
 * The transport knows ids, not roles, and the ids of the venues, tokens and
 * workers live in files that import this one. So a harness registers the graph
 * it is running against; the app registers nothing and only the game is known.
 * An `Admin.*` write is `admin` whatever it targets, so funding is never
 * mistaken for player traffic on the authority.
 */
export type PidRole = 'game' | 'rune' | 'element' | 'venue.internal' | 'venue.external'
  | 'pair.internal' | 'pair.external' | 'hunt.worker' | 'battle.worker' | 'admin';

type BalanceReadLeg = { status: number; headersMs: number; bodyMs?: number };
type BalanceReadTiming = {
  firstBucket: BalanceReadLeg;
  geometry?: Partial<BalanceReadLeg> & { shared: boolean; waitMs: number };
  correctedBucket?: BalanceReadLeg;
};
// An opt-in swarm read wrapper can attach timings to the Response without changing its headers.
const BALANCE_READ_TIMING: unique symbol = Symbol.for('paralith.balance-read-timing');
type BalanceTimedResponse = Response & {
  [BALANCE_READ_TIMING]?: { timing: BalanceReadTiming; bodyLeg?: BalanceReadLeg };
};

/**
 * One unsigned GET, as the node answered it.
 *
 * `status` is what the read MEANT, not the HTTP code: an HTML body at 200 is
 * the node's own landing page for a key the process never published, so it is
 * `html200` and the caller gets "absent". `error` is a read that never got an
 * answer, or one outside the classes a harness acts on (a 400, say); the raw
 * code is in `httpStatus`.
 */
export type ReadTiming = {
  /** Wall clock (ms since epoch) when the read started. */
  at: number;
  node: string;
  pid: string | null;
  pidRole: PidRole | null;
  /** `now/<key>` gives the key; any other path is reported whole. */
  key: string;
  ms: number;
  status: 'ok' | 'absent' | 'html200' | '5xx' | '429' | 'timeout' | 'error';
  httpStatus: number | null;
  balanceReadTiming?: BalanceReadTiming;
};

const READ_PATH = /^(https?:\/\/[^/]+(?:\/.*?)?)\/([A-Za-z0-9_-]{43})~process@1\.0\/(.*)$/;
const HTML_BODY = /^<!DOCTYPE html|^<html/i;

/**
 * How long ONE unsigned read may wait for an answer, by what it asks for.
 *
 * A read used to have no timeout at all: `fetch` was handed only the caller's
 * signal, so a request the node never answered hung for as long as the page
 * lived — and the transport retry below then issued it a second time.
 *
 * The two classes of read are bounded separately because they fail for
 * different reasons. Measured 2026-09-29 across a 26-agent audit run: a
 * published `/now/<key>` is p50 4 ms, so one that has not answered inside
 * `NOW_READ_TIMEOUT_MS` is a lost request and re-issuing it is cheap. The
 * read-your-write `compute&slot=N` pull is p50 482 ms but p90 29.5 s, p99
 * 42.8 s, max 46.5 s, with 9.9% of them over 30 s — and 99.89% of them ask for
 * a slot AT OR ABOVE the process head, so the request is a long-poll for a
 * computation the process's single worker has not started yet (~260 ms/slot of
 * backlog ahead of it). It is not slow disk and it is not a read to retry.
 *
 * Hence the rule this file now enforces: a compute read is bounded but NEVER
 * re-issued. The node finishes the computation whether or not this client is
 * still listening, so the timeout loses the OBSERVATION and never the write,
 * and the observation is recovered where it is cheap — the published reply ring
 * (`publishedReply`), then the caller's own published state — instead of asking
 * the node for the same expensive computation again while it is struggling.
 */
export const NOW_READ_TIMEOUT_MS = 3_000;
/** Absent answers in a row (404, HTML at 200, empty) before a held value is let go. */
export const ABSENT_CONFIRMATIONS = 3;
/** Polls in a row a held value has stood in for before the page calls it stale. */
export const STALE_AFTER_MISSES = 3;
/** A held value not asked for in this long no longer counts toward staleness. */
export const STALE_FORGET_MS = 20_000;
export const COMPUTE_READ_TIMEOUT_MS = 6_000;
/**
 * `push&slot=` is NOT a published read and must not inherit the published-read
 * budget. It walks the outbox and delivers to every target, recursively to
 * `push-max-depth` (16 on this node), and each hop queues behind whatever else
 * its target process is computing -- so one request's latency is the sum of its
 * whole cascade. Measured on the live node 2026-10-01: p50 470 ms but p90 11.7 s
 * and p99 18.3 s.
 *
 * It previously fell through to NOW_READ_TIMEOUT_MS (3 s, sized for reads whose
 * p50 is 4 ms) because the only route test was for `compute&slot=`. With the
 * post-timeout retry deliberately removed, that aborted a large share of pushes
 * client-side while the node went on to complete them -- writes that never came
 * back. 30 s clears the measured p99 with margin; a push slower than that is a
 * real fault and should surface as one.
 */
export const PUSH_READ_TIMEOUT_MS = 30_000;

/** The one read class that must never be retried. */
const COMPUTE_READ = /\/compute&slot=/;
// Matches `push&slot=` and `push?...`, i.e. both the slot-addressed push read and
// the composed write route.
const PUSH_READ = /\/push[&?]/;

/**
 * A read gave up on its own budget.
 *
 * Deliberately not the platform's `TimeoutError`: `throwIfCancelled` rethrows
 * anything named `AbortError` or `TimeoutError` because those mean the caller
 * is gone. A read budget expiring means the opposite — the caller is still
 * waiting and the transport owes it a cheaper answer — so it must be a distinct
 * class that recovery can see. 408 so `writeOutcome` reads it as `timeout`.
 */
export class ReadTimeoutError extends NetworkError {
  readonly timedOut = true;

  constructor(readonly url: string, readonly budgetMs: number) {
    super(`read timed out after ${budgetMs} ms`, 408);
    this.name = 'ReadTimeoutError';
  }
}

/**
 * `signal`, additionally aborted after `ms`.
 *
 * Composed by hand rather than with `AbortSignal.any` so the listener is
 * REMOVED when the request settles. A caller's signal outlives a single read by
 * design — one controller per action, dozens of reads under it — and a listener
 * left behind per read accumulates on it for the life of the action.
 */
function boundedSignal(ms: number, signal?: AbortSignal): {
  signal: AbortSignal; release: () => void;
} {
  const timeout = AbortSignal.timeout(ms);
  if (!signal) return { signal: timeout, release: () => {} };
  const controller = new AbortController();
  const fromOuter = () => controller.abort(signal.reason);
  const fromTimeout = () => controller.abort(timeout.reason);
  if (signal.aborted) fromOuter();
  else {
    signal.addEventListener('abort', fromOuter, { once: true });
    timeout.addEventListener('abort', fromTimeout, { once: true });
  }
  return {
    signal: controller.signal,
    release: () => {
      signal.removeEventListener('abort', fromOuter);
      timeout.removeEventListener('abort', fromTimeout);
    },
  };
}

// Writes --------------------------------------------------------------------

/**
 * What one signed write actually spent, split by phase.
 *
 * A single round-trip number cannot be acted on. "Slow" has four unrelated
 * causes here and they call for opposite responses. Building and signing the
 * item is local CPU and says nothing about the node. The POST is the scheduler
 * admitting the message, and is where an overloaded or bundler-blocked
 * scheduler shows up. The reply read is pull-based COMPUTE, and is where
 * published-state size shows up. Splitting them is the difference between
 * "the node is slow" and "our own state got too big".
 *
 * All values are milliseconds. `readMs` and `attempts` are absent when the
 * caller never waited for a reply.
 */
export type TransportTiming = {
  action: string | null;
  slot: number | null;
  node: string;
  /** The process the write was addressed to. */
  pid: string;
  /** See `setPidRoles`; null for a process no harness has named. */
  pidRole: PidRole | null;
  /** Wall clock (ms since epoch) before the item was built or signed. */
  t0: number;
  /** Wall clock (ms since epoch) when `send` returned or threw. */
  t1: number;
  /** The outbox push and its confirmation read, when this write had one. */
  pushMs?: number;
  /**
   * What happened, and the only field latency percentiles may filter on. `ok`
   * above stays "the transport returned a reply", which a refusal also is.
   */
  outcome: WriteOutcome;
  /** Folding tags and choosing a node, before the wallet is touched. */
  buildMs: number;
  /** `wallet.signDataItem` — building the ANS-104 item and signing it. */
  signMs: number;
  /** POST /schedule until the node answers with a slot. */
  postMs: number;
  /** buildMs + signMs + postMs, including any node fallback that was tried. */
  sendMs: number;
  /** Reading the computed reply back, across every attempt it took. */
  readMs?: number;
  /** How many compute reads were needed before the reply existed. */
  attempts?: number;
  /** Signed item size. The POST is proportional to it. */
  bytes: number;
  /** Times the node refused the item at its door (`hb-admission: busy`) before this outcome. A load signal, not an error. */
  refusals?: number;
  ok: boolean;
  error?: string;
};

/** The Action a write carries, last one winning, as `sendMessage` folds it. */
function actionOf(tags: Tag[]): string | null {
  let action: string | null = null;
  for (const t of tags) if (t.name.toLowerCase() === 'action') action = String(t.value).toLowerCase();
  return action;
}

export type WriteOutcome ='ok' | 'rejected' | 'accepted-unread' | 'delivery-failed'
  | 'post-failed' | 'rate-limited' | 'timeout' | 'refused' | 'gas-required';

/**
 * Classify how one write ended.
 *
 * A reply carrying `error` is the handler refusing the action: it arrived, and
 * it is not a round trip anyone waited for. Everything after an accepted slot
 * has its own error class; everything before one never reached the process.
 */
function writeOutcome(reply: unknown, error: unknown): WriteOutcome {
  if (error === undefined) {
    return reply !== null && typeof reply === 'object' && 'error' in reply
      && Boolean((reply as { error?: unknown }).error) ? 'rejected' : 'ok';
  }
  if (error instanceof OutboxDeliveryError) return 'delivery-failed';
  if (error instanceof AcceptedWriteError) return 'accepted-unread';
  if (error instanceof AdmissionRefusedError) return 'refused';
  // Refused for gas before it was scheduled: never accepted, like a door refusal.
  if ((error as { name?: string } | null)?.name === 'GasRequiredError') return 'gas-required';
  const name = (error as { name?: string } | null)?.name;
  const cause = (error as { cause?: { name?: string } } | null)?.cause?.name;
  const status = (error as { status?: number } | null)?.status;
  if (name === 'AbortError' || name === 'TimeoutError' || cause === 'AbortError'
    || cause === 'TimeoutError' || status === 408) return 'timeout';
  if (status === 429) return 'rate-limited';
  return 'post-failed';
}

export type Sent = {
  slot: number;
  id: string | null;
  node: string;
  action: string | null;
  timing?: {
    buildMs: number; signMs: number; postMs: number; sendMs: number; bytes: number;
  };
};

/**
 * Sign and schedule a message. Returns the slot it landed in.
 *
 * Tag names become HTTP headers and headers are case-insensitive, so `Action`
 * and `action` are the SAME field. Sending both makes the item invalid and the
 * node answers a bare `400 Message is not valid.` naming nothing — so tags are
 * folded to lowercase and deduplicated here, last one winning.
 */
/**
 * The two waits inside a write, published separately.
 *
 * A write does not have one duration, it has two, and they belong to different
 * people. The first is the WALLET: the item is built and handed to
 * `signDataItem`, and until the player approves it in the extension nothing
 * has been sent, nothing is owed, and rejecting costs nothing. The second is
 * the CHAIN: the signed item is scheduled and the process has to compute it,
 * which is the one to forty-five seconds this node actually takes.
 *
 * A screen that starts animating on the CLICK is animating through the first
 * wait — behind a modal the player is still reading — and has to unwind the
 * whole thing if they hit reject. So the phases are published and the screens
 * key off them: `signing` up to the signature, `settling` from the signature
 * to the computed reply.
 */
export type WritePhase = 'signing' | 'settling';
export type WritePhaseSink = (phase: WritePhase) => void;

export type AcceptedWrite = { process: string; slot: number };

/** A message the wallet signed and a scheduler accepted: enough to open it, and what it computed, in Lunar. */
export type SignedWrite = { process: string; slot: number; id: string | null; node: string };
type SignedScope = (write: SignedWrite) => void;

/** ANS-104 signature length by signature type (arweave, ed25519, ethereum, solana). */
const SIGNATURE_BYTES: Record<number, number> = { 1: 512, 2: 64, 3: 65, 4: 64 };

/**
 * A signed item's own id: base64url SHA-256 of its signature. This, not an
 * `id` a node's reply may carry, names the message the wallet signed: a reply's
 * `id` can be the unsigned (hmac) id, the assignment's or a result's, and a
 * Lunar link to that opens something other than what the player signed.
 */
export async function signedItemId(raw: Uint8Array): Promise<string | null> {
  const size = SIGNATURE_BYTES[raw[0] | (raw[1] << 8)];
  if (!size || raw.length < 2 + size) return null;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', raw.subarray(2, 2 + size) as BufferSource));
  let text = '';
  for (const byte of digest) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Module-wide, not per transport: an action may sign through any transport in the page.
const openSignedScopes = new Set<SignedScope>();
let synchronousSignedScope: SignedScope | null = null;

/**
 * Run `body` and collect the messages it signs, for the toast that reports it.
 *
 * A send started synchronously inside `body` is always its own. One started after
 * an await belongs to `body` only while no other tracked action is open: with two
 * open, it could be either, so neither gets it. A wrong link is worse than none.
 */
export async function trackSignedWrites<T>(body: () => Promise<T>): Promise<{ value: T; writes: SignedWrite[] }> {
  const writes: SignedWrite[] = [];
  const scope: SignedScope = (write) => { writes.push(write); };
  const previous = synchronousSignedScope;
  openSignedScopes.add(scope);
  synchronousSignedScope = scope;
  let result: Promise<T>;
  try {
    result = body();
  } finally {
    synchronousSignedScope = previous;
  }
  try {
    return { value: await result, writes };
  } finally {
    openSignedScopes.delete(scope);
  }
}

/** The scope a send started now belongs to (see `trackSignedWrites`). */
function currentSignedScope(): SignedScope | null {
  if (synchronousSignedScope) return synchronousSignedScope;
  if (openSignedScopes.size !== 1) return null;
  const [only] = openSignedScopes;
  return only;
}

type WriteLifecycle = {
  phase: WritePhaseSink;
  accepted?: (write: AcceptedWrite) => void;
};

/**
 * Fold tags into the lowercase, deduplicated field map a node will accept.
 *
 * Tag names become HTTP headers and headers are case-insensitive, so `Action`
 * and `action` are the SAME field. Sending both makes the item invalid and the
 * node answers a bare `400 Message is not valid.` naming nothing — so tags are
 * folded to lowercase and deduplicated here, last one winning.
 *
 * ONE copy, shared by both write shapes. A field rule applied on one path and
 * not the other is a write that works until someone flips a flag.
 */
function itemFields(tags: Tag[]): Map<string, string> {
  const fields = new Map<string, string>();
  const put = (name: string, value: unknown) => {
    if (value === undefined || value === null) return;
    fields.set(String(name).toLowerCase(), String(value));
  };
  put('type', 'Message');
  for (const t of AO_TAGS) put(t.name, t.value);
  // When this was signed: a contract honours a wallet's message once, and only
  // within minutes of it (backend/native/fresh.lua). A tag may override it.
  put('signed-at', String(Date.now()));
  for (const t of tags) put(t.name, t.value);
  // ANS-104 items are content-addressed, so two identical messages have the
  // same id, and our scheduler assigns a signed message at most once per
  // process (a second copy is 409 "Message already scheduled"). Two identical
  // actions, "feed twice in a row", must therefore differ in a byte.
  put('random-seed', String(Math.floor(Math.random() * 1e9)));
  return fields;
}

/**
 * Deliver whatever a computed slot put in its outbox.
 *
 * A process cannot send anything by itself. When a handler wants to reach
 * another process it writes the message into `results.outbox`, and the message
 * sits there until somebody asks the node to push it. Nothing does that
 * automatically — not the scheduler, not the next read — so a cross-process
 * action that is never pushed is a message the sender believes it sent.
 *
 * That is not theoretical. `Rune.Withdraw` deducted a player's runes and asked
 * the token to mint them; the token's slot count never moved, the tokens were
 * never minted, and the runes were gone. Pushing is the other half of every
 * message that crosses a process boundary.
 *
 * THE PUSH RESPONSE IS NOT THE VERDICT. Measured on the live node
 * (`hyperbeam.tylerw.ai`, game `Icr5SQ…`, token `x7qflC…`) over 8 pushes of a
 * slot carrying a real outbox: HTTP 500 every single time, 11.7 s to 27.5 s,
 * and the mint landed on the token every single time — visible at
 * `/<rune>~process@1.0/now/balance-<addr>` (now its `balances-<n>` bucket) 14.6–15.4 s after the withdrawal was
 * scheduled. The 500 body is a HyperBEAM error page whose stacktrace is
 * `hb_cache:write/2` under `dev_push:push_result_message/4`: the node crashes
 * CACHING the push result, after both hops have been delivered and computed.
 * The same body carries the proof — `mint-notice -> {target: <game>, slot: N}`.
 * The trigger is the token's `credit-notice`, which `rune.lua` targets at a
 * WALLET address; a wallet is not a process, the 404 sub-message lands in the
 * result map, and normalizing that map for the cache is what dies. So for
 * `Rune.Withdraw` on this deployment the status code means the opposite of the
 * obvious: 200 means the withdrawal was REJECTED (no outbox to walk — measured
 * at 1.35 s), and 500 means the delivery RAN.
 *
 * Hence `pushSlot` reports what happened rather than a verdict, and
 * `deliverSlot` takes its verdict from a caller-supplied `confirm` read when
 * one is available.
 */
export type PushOutcome = {
  /** The node answered this push request at all. */
  responded: boolean;
  /** The HTTP status it answered with, or null when no response arrived. */
  status: number | null;
  /** `res.ok`. The only signal from a node that does not deliver outboxes itself. */
  ok: boolean;
  /**
   * The receipts' verdict, from a node that delivers outboxes itself: every
   * outbox entry has a definitive receipt (`parsePushReceipts`). Null when
   * the node gives no receipts; then `ok` is all there is.
   */
  delivered?: boolean | null;
  /** A delivering node said it does not deliver this process (`pushVerdict`). */
  notDelivering?: boolean;
};

/**
 * Ceiling on the single push request.
 *
 * The old value was 10_000, and 10 s is below the FLOOR of the measured
 * distribution (11.7 s min, 27.5 s max over 8 live pushes) — so no attempt ever
 * completed, and three of them burned a 30 s budget before reporting a failure
 * that had not happened. Worse, the abort landed in the wrong place: a push
 * aborted at 1 s or 5 s delivered NOTHING (the withdrawal stayed deducted and
 * `pending` — the original destroyed-rune bug), while one aborted at 12 s
 * delivered at +15.4 s. The point of no return is somewhere between 5 s and
 * 12 s and the old 10 s window straddled it, which is how one soak produced
 * both failure modes at once.
 *
 * So this is not a latency budget to be tuned down. It is a generous ceiling on
 * a socket that must be allowed to run past that boundary. Nothing waits on it:
 * when a `confirm` read is available `deliverSlot` returns on that instead and
 * deliberately leaves the push running.
 */

/**
 * How long a push SOCKET may stay open, as opposed to how long a caller waits
 * for its verdict (the delivery timeout).
 *
 * The node runs a push inline in the request that asked for it, and closing
 * that request kills the delivery wherever it had got to -- confirmed by the
 * node operator on 2026-09-25: 622 of 14,387 pushes (4.3%) died in flight in
 * one window, silently, because nothing records whether an outbox entry
 * reached its target. This client used to close the socket at 90 s, and under
 * load a push's own p50 was 77-90 s, so it was cutting off its own deliveries.
 * The socket now stays open until the node finishes; this cap exists only so a
 * Node host (the swarm, a script) cannot be held open forever by a push that
 * never answers. On a node that delivers outboxes itself the push is a read of
 * the delivery receipts, and closing it loses nothing but the observation.
 *
 * `PUSH_SOCKET_CAP_MS` is shared (transport-timeouts.mjs) because a Node host
 * has to raise undici's `headersTimeout`/`bodyTimeout` to it as well
 * (keepalive.mjs): their 300 s default used to abort the socket first.
 */

/**
 * How long to keep asking the confirmation read whether delivery landed.
 *
 * Measured landing: 14.6 s / 15.2 s / 15.0 s / 15.4 s after scheduling, with
 * the push started immediately. Here the push starts after the reply read, so
 * the slot is already computed and this is if anything pessimistic. 40 s is
 * ~2.6x the measured maximum: long enough that a landed mint is never called a
 * failure, short enough that the player is not held for the 90 s the push
 * itself is allowed.
 */
// Matched to PUSH_TIMEOUT_MS deliberately. A confirmation window SHORTER than
// the push window declares failure while the delivery it is waiting on is
// still in flight -- which is the false negative this whole change exists to
// remove, and under load it is not rare. The common path still returns in the
// measured 12.9-15.4 s; only the already-abnormal case waits longer.


/**
 * Gap between confirmation reads. The token's balance key (one byte then; one
 * of 32 small `balances-<n>` buckets since the fold) answered in 111–375 ms
 * (median 129 ms over 6 samples), so polling it is close to free;
 * the interval exists to keep a 40 s window from becoming 300 requests.
 */
const CONFIRM_INTERVAL_MS = 750;

/**
 * The gap for an asset move between the game and a token (`withdrawAsset`,
 * `depositToGame`). Its credit lands one hop (~250 ms) after the source slot,
 * so the immediate first read misses about half the time, and at 750 ms those
 * moves waited ~1.5 s for a credit that was readable at ~0.6 s (obs,
 * 2026-11-16: Burn round trips bimodal at ~0.65 s and ~1.45 s). Only a move
 * that never lands polls the whole window, ~160 one-byte reads.
 */
export const ASSET_CONFIRM_INTERVAL_MS = 250;

export type DeliveryOptions = {
  process?: string;
  node?: string;
  /** Ceiling on the push socket. Defaults to the host delivery timeout (90 s in the browser). */
  timeoutMs?: number;
  /**
   * The read that decides whether delivery landed.
   *
   * When supplied this is the ONLY verdict; the push's status is recorded and
   * ignored. It must be a cheap published read that proves the DOWNSTREAM
   * effect exists — for a withdrawal, that the recipient's token balance has
   * risen by the amount asked. `game.ts` builds that closure, because this file
   * does not know which process holds the tokens or who is withdrawing.
   *
   * Resolve false for "not yet"; never throw for a transient read failure.
   */
  confirm?: () => Promise<boolean>;
  /** Wall-clock budget for the confirmation poll. Defaults to 40 s. */
  confirmTimeoutMs?: number;
  /** Gap between confirmation reads. Defaults to 750 ms. */
  confirmIntervalMs?: number;
};

export type DeliveryResult = {
  /** The verdict: `confirm` when there was one, else the receipts, else `res.ok`. */
  delivered: boolean;
  /** What the confirmation read concluded, or null when none was supplied. */
  confirmed: boolean | null;
  /** The push's HTTP status, for the error a caller has to act on. */
  status: number | null;
  responded: boolean;
  /** The node said it does not deliver this process (`PushOutcome`). */
  notDelivering: boolean;
};

function throwIfCancelled(signal: AbortSignal | undefined, error?: unknown): void {
  if (signal?.aborted) {
    throw signal.reason ?? error ?? new DOMException('The request was aborted.', 'AbortError');
  }
  const name = (error as { name?: string } | undefined)?.name;
  if (name === 'AbortError' || name === 'TimeoutError') throw error;
}

/** A pause between polls that a background tab cannot stretch; see `poll-wait.mjs`. */
async function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  throwIfCancelled(signal);
  await pollWait(ms, signal);
}
const KNOWN_HEAD_FRESH_MS = 1_000;

/**
 * A 5.3b contract publishes its recent replies at `now/replies-<slot % 64>`, a
 * JSON object of slot -> that slot's exact `results/output/data` (see
 * `backend/native/lua53b.lua`). Once the head is at or past a slot this is the
 * cheap way to its reply: `/now` is the head every reader shares, while
 * `compute&slot=N` for a slot the head has passed makes the node rebuild N by
 * replaying deltas from the last checkpoint -- measured at ~295 s per read on
 * 2026-09-28 under the swarm, serialised behind every other write.
 *
 * Null means "not there": a process that does not publish replies, a slot that
 * has aged out, or a bucket count that differs. The caller falls back to the
 * compute read, which is always correct, only slow.
 *
 * `REPLY_BUCKETS` MUST match `Lua53bRepliesBuckets` in
 * `backend/native/lua53b.lua` and `REPLY_WINDOW` its `Lua53bRepliesWindow`. Both
 * are 64, and `buckets == window` is the whole point: the contract's ring loop
 * then steps by `window` and a bucket holds exactly ONE reply, so a slot
 * republishes ~6 KB instead of rewriting a 160-430 KB bucket of 32 replies --
 * that ring was 74% of the node's store growth at 256/8. Nothing about the
 * LOOKUP changes: a bucket is still a JSON object keyed by the slot number as a
 * string, so this client still reads `String(slot)` out of
 * `replies-<slot % buckets>`.
 *
 * A MISMATCH IS SAFE, AND LOOKING UP BY SLOT IS WHY. With the counts
 * disagreeing this client would ask for `replies-<slot % 8>` while the contract
 * wrote `replies-<slot % 64>`: for most slots that key does not exist (404 ->
 * null -> the compute read), and for the slots where the two remainders happen
 * to agree it DOES exist and holds a different slot's reply. Asking the bucket
 * for this slot's own number is what turns that into a miss instead of another
 * player's result: no `String(slot)` entry, null, fall back. Never index a
 * bucket positionally, and never return "the only entry" because a bucket now
 * usually has exactly one.
 *
 * `REPLY_WINDOW` is also the retention: a reply survives 64 slots, after which
 * the next slot with the same remainder overwrites its bucket. That is the
 * ceiling `LATE_REPLY_SLOTS` (50) has to stay under, and it is why shrinking the
 * window further is not free.
 */
export const REPLY_BUCKETS = 64;
export const REPLY_WINDOW = 64;

export type ReadSlotOptions = {
  process?: string;
  node?: string;
  /**
   * Maximum cached-head recovery polls. `timeoutMs` normally binds first; this
   * only stops a node that answers the head instantly and forever.
   */
  attempts?: number;
  /** First recovery pause. Each later pause doubles, capped by `maxDelayMs`. */
  delayMs?: number;
  /** Ceiling on a single recovery pause. Raised to `delayMs` if smaller. */
  maxDelayMs?: number;
  /**
   * Hard wall-clock budget for RECOVERY, measured from the moment the compute
   * read failed. The compute read itself is never cut short — on a slow node it
   * is the action — so this bounds the failure path only. Raise it for a
   * caller that would rather wait than reconcile.
   */
  timeoutMs?: number;
  /**
   * How long to wait for the computed head to reach this slot before the
   * compute read. See the note in `readSlot`: on a node whose worker advances
   * the head by itself this is one round trip and removes the race; on one that
   * does not, it is a flat cost per action, which is why it is small and
   * separately tunable rather than folded into `timeoutMs`.
   */
  settleHeadMs?: number;
  /**
   * Skip the reply (throw `LateReplyError`) when the process head is more than
   * this many slots past the write's slot. `0` always reads. Default
   * `LATE_REPLY_SLOTS`.
   */
  lateAfterSlots?: number;
  signal?: AbortSignal;
  /**
   * Called once per compute read. A reply that took four attempts and one that
   * arrived on the first are the same elapsed time from very different causes,
   * and only the count separates them. Diagnostics only — nothing here changes
   * what is read.
   */
  onAttempt?: () => void;
};

// The composed write ---------------------------------------------------------

/**
 * ONE request per mutation: sign, schedule, compute and read the reply.
 *
 * The legacy shape below costs four requests for one change — POST /schedule, a
 * head probe, the `compute&slot=N` pull, sometimes a confirm read — and the pull
 * is this client's entire latency tail (p50 482 ms, p90 29.5 s), because it asks
 * for a slot the process has not reached yet and then holds the connection open
 * while the single worker grinds its backlog.
 *
 * `POST /<pid>~process@1.0/push` does all of it in one
 * request and returns the changed record inline, so the computation happens
 * UNDER the request through the live worker instead of being polled for. The
 * request shape and the reply parsing are the ones already proven out of band in
 * `backend/native/swarm/throughput-push.mjs`; `composedReplyData` below walks
 * the multipart parts rather than regexing the whole body, so a reply
 * containing a boundary-shaped line cannot be cut short or matched to the wrong
 * part.
 *
 * It ships behind a flag, defaulting OFF, for two reasons that are not about
 * confidence in the shape. A node that does not offer `push` fails EVERY write,
 * so the legacy path has to stay reachable without a deploy. And a composed
 * request that has to be abandoned is ambiguous by construction: the slot comes
 * back only in the response, so a client that stops listening loses its handle
 * on an item the node may already have scheduled. See `setComposedWrites`.
 */
const COMPOSED_PUSH_PATH = 'push';

/**
 * Bound on the composed request. Generous on purpose: unlike a read, giving up
 * here is ambiguous, so the budget exists to stop a hang, not to shed load.
 */
export const COMPOSED_WRITE_TIMEOUT_MS = 30_000;

/** The node does not offer the composed form. Nothing was scheduled. */
class ComposedUnsupportedError extends NetworkError {
  readonly composedUnsupported = true;

  constructor(message: string, status?: number) {
    super(message, status);
    this.name = 'ComposedUnsupportedError';
  }
}

const COMPOSED_FLAG = ['1', 'true', 'on', 'yes'];

/**
 * The reply record out of a composed push response.
 *
 * HyperBEAM answers with a multipart bundle and puts the reply in one of two
 * places depending on how the node serialised it: a part named
 * `results/output/data` (or `output/data`) whose BODY is the value, or a part
 * named `results/output` (or `output`) carrying it as an inline `data:` header.
 * Both are accepted, the explicit data part winning.
 *
 * Returns null when there is no output part at all. That is "the composed form
 * did not answer", which the caller recovers from by reading the slot — never by
 * writing again.
 */
export function composedReplyData(body: string, contentType?: string | null): string | null {
  const text = String(body ?? '');
  if (text.trim() === '') return null;
  const boundary = contentType?.match(/boundary="?([^";,\s]+)"?/i)?.[1]
    ?? text.match(/^--([^\r\n]+?)(?:--)?\r?\n/)?.[1]
    ?? null;
  if (boundary) {
    let inline: string | null = null;
    for (const chunk of text.split(`--${boundary}`)) {
      const part = chunk.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
      if (part === '' || part === '--') continue;
      const gap = part.search(/\r?\n\r?\n/);
      const headers = gap === -1 ? part : part.slice(0, gap);
      const value = gap === -1 ? '' : part.slice(gap).replace(/^\r?\n\r?\n/, '');
      const name = headers
        .match(/content-disposition:[^\r\n]*?name="([^"]+)"/i)?.[1]?.toLowerCase();
      if (name === undefined) continue;
      if (name === 'results/output/data' || name === 'output/data') return value;
      if (name === 'results/output' || name === 'output') {
        const header = headers.match(/(?:^|\r?\n)data:[ \t]*([^\r\n]*)/i)?.[1];
        if (header !== undefined && header !== '') inline = header;
        else if (value !== '') inline = value;
      }
    }
    if (inline !== null) return inline;
  }
  // Not a bundle at all: a node that answered the value directly.
  if (!/content-disposition:/i.test(text)) return text.trim();
  return null;
}

/**
 * Sign, schedule, read back this message's own reply, and push its outbox when
 * the computed result carries one.
 *
 * The push is what makes an action that reaches another process actually reach
 * it; see `pushSlot`. The reply read returns the result's outbox verdict with
 * the reply (`slot-result.mjs`), so a write with nothing to deliver never asks
 * HyperBEAM to walk an empty outbox, and no action list has to be kept.
 *
 * Delivery is attempted after the reply read, or after that read's bounded
 * timeout. Undelivered outboxes report a distinct error carrying the accepted
 * slot and explicitly tell callers not to replay the game action.
 *
 * The push happens exactly once, and its HTTP status is only the verdict when
 * `deliveryOptions.confirm` is absent — see `deliverSlot` for the measurements
 * behind both of those.
 */
export type SendOptions<T> = {
    data?: string; process?: string; node?: string; signal?: AbortSignal;
    /**
     * Recovery tuning for the reply read. `timeoutMs` is the one that matters:
     * it caps how long a failing read can hold a button before the caller gets
     * the durable `AcceptedWriteError` and reconciles.
     */
    readOptions?: Omit<ReadSlotOptions, 'process' | 'node' | 'signal'>;
    /**
     * How the outbox push is bounded and, more importantly, how its success is
     * decided. There is deliberately no `attempts` here: a second push
     * re-executes the outbox and mints again (see `deliverSlot`), so a retry is
     * not something a caller may ask for.
     * A callback selects confirmation from the reply, e.g. only when a DAO
     * command paid out. Undefined means the accepted reply could not be read.
     */
    deliveryOptions?: Omit<DeliveryOptions, 'process' | 'node'>
      | ((reply: T | undefined) => Omit<DeliveryOptions, 'process' | 'node'>);
    /**
     * Whether `deliveryOptions.confirm` judges this write's push. The push
     * itself follows the result's outbox, whatever this says (a rejected
     * handler that emitted, such as a DAO sweep, is pushed too); the one thing
     * this adds is a push (the wait for the confirm) when the outbox could not
     * be read. A boolean or `always` holds even when the reply read fails; a
     * predicate is asked of a computed reply.
     * Also keeps the write off the composed path.
     */
    requiredOutbox?: boolean | 'always' | ((reply: T) => boolean);
    /** Same accepted-slot callback as rune-ao; used to follow a signed chain. */
    onSent?: (sent: { slot: number; node: string; id: string | null }) => void;
    /**
     * Take the composed one-request write for THIS write, overriding the session
     * flag (`setComposedWrites`, `VITE_HB_COMPOSED_PUSH`). Ignored with
     * `requiredOutbox`: those take schedule -> read -> push, for the confirm.
     */
    composed?: boolean;
};

/** What signs. Any ArweaveWallet-shaped object will do; only signDataItem is used. */
export type HyperbeamSigner = {
  signDataItem(item: { data: string | Uint8Array; target?: string; tags: { name: string; value: string }[] }): Promise<ArrayBuffer>;
};

/** One deployment and one signer. */
export type HyperbeamConfig = {
  /** The deployment graph (graph.json): node, processes, owner. */
  graph: HyperbeamGraph;
  /** The signer for each write, looked up at write time; null means none connected. */
  signer?: () => HyperbeamSigner | null;
  /** Build-time switches (VITE_*); see setComposedWrites. */
  env?: Record<string, unknown>;
  /** The connected address, for callers that act as "me"; null when none is. */
  activeAddress?: () => Promise<string | null>;
};

export type HyperbeamGraph = {
  node: string;
  owner?: string;
  huntNode?: string;
  rankingNode?: string;
  processes: Record<string, any> & { game: string };
};

export function createHyperbeamTransport(config: HyperbeamConfig) {
  const graph = config.graph as any;
  const env: Record<string, unknown> = config.env ?? {};
  const getWallet = (): HyperbeamSigner | null => config.signer?.() ?? null;
  const activeAddress = config.activeAddress ?? (async (): Promise<string | null> => null);

  const stateReads = createReadCoalescer();
  let transportTimeouts = resolveTransportTimeouts();

  /** Host-specific waits; null restores interactive defaults. Never changes retry semantics. */
  function setTransportTimeouts(next: Partial<TransportTimeouts> | null): void {
    transportTimeouts = resolveTransportTimeouts(next ?? {});
  }

  /** Node to talk to. From `graph.json`, generated from the deployment record. */
  const HB_NODE: string = graph.node;

  /**
   * Fallback nodes.
   *
   * A caveat that is easy to get wrong: a process is bound to the scheduler it
   * was spawned on. Another node can only serve it if it can fetch it. More
   * importantly, a network failure or 5xx after POST begins may hide an accepted
   * message, so replaying the signed item on a fallback can execute it twice.
   * Fallback is therefore used only for the narrow, explicit pre-acceptance
   * responses classified below; ambiguous writes stop immediately and must be
   * reconciled rather than retried.
   */
  const HB_NODES: string[] = [HB_NODE];

  /**
   * The game process. Sharded, the shard holding bucket 0: the one the
   * game-wide constants (`catalog`, `monsterindex`, `battlefleet`) are read from,
   * which every shard publishes alike. An account's own state and writes go to
   * `gameProcessFor(address)`.
   */
  const GAME_PROCESS: string = graph.processes.game;

  /**
   * The shards, the market and the lobby, from the graph (absent unsharded:
   * one game, an in-process market and lobby).
   */
  const SHARDS: ShardMap = shardMap(graph.processes as ShardProcesses);

  /** The game process that serves `address`: its shard, or the one game. */
  const gameProcessFor = (address: string): string => processFor(SHARDS, address) || GAME_PROCESS;

  /**
   * Where an unaddressed read of `key` goes: `player-<address>` to that
   * account's shard, everything else to `GAME_PROCESS`.
   */
  const gameProcessForKey = (key: string): string =>
    SHARDS.sharded && key.startsWith('player-') ? gameProcessFor(key.slice('player-'.length)) : GAME_PROCESS;

  /** Separate roaming/battle authority. Empty until `deploy-hunt.mjs` wires it. */
  const HUNT_PROCESS: string = graph.processes.hunt;
  const HUNT_NODE: string = graph.huntNode;

  /** Seasonal faction ranking and events. Empty until deploy-ranking.mjs records it. */
  const RANKING_PROCESS: string = graph.processes.ranking;
  const RANKING_NODE: string = graph.rankingNode;

  /**
   * Public address that owns `GAME_PROCESS`.
   *
   * Knowing an address is not authorization: every `Admin.*` write is still
   * verified from the message signature by Lua. Publishing it lets the client
   * avoid signing a throwaway `Stats` message merely to decide whether the
   * connected address should see the owner console.
   */
  const GAME_OWNER: string = graph.owner;

  const pidRoles = new Map<string, PidRole>();

  function setPidRoles(roles: Record<string, PidRole> | null): void {
    pidRoles.clear();
    for (const [pid, role] of Object.entries(roles ?? {})) pidRoles.set(pid, role);
  }

  function roleOf(pid: string | null, action?: string | null): PidRole | null {
    if (action && action.toLowerCase().startsWith('admin.')) return 'admin';
    if (!pid) return null;
    return pidRoles.get(pid) ?? (pid === GAME_PROCESS || SHARDS.pids.includes(pid) ? 'game' : null);
  }

  let readObserver: ((timing: ReadTiming) => void) | null = null;

  function setReadObserver(fn: ((timing: ReadTiming) => void) | null): void {
    readObserver = fn;
  }

  function observeRead(
    url: string, started: number, startedAt: number,
    status: ReadTiming['status'], httpStatus: number | null, balanceReadTiming?: BalanceReadTiming,
  ): void {
    if (!readObserver) return;
    const m = url.match(READ_PATH);
    const path = m ? m[3] : url;
    const pid = m ? m[2] : null;
    try {
      readObserver({
        at: startedAt,
        node: m ? m[1] : url,
        pid,
        pidRole: roleOf(pid),
        key: (path.startsWith('now/') ? path.slice(4) : path).replace(/\?v=\d+$/, ''),
        ms: performance.now() - started,
        status,
        httpStatus,
        ...(balanceReadTiming ? { balanceReadTiming } : {}),
      });
    } catch { /* observers never throw */ }
  }

  const readBudgetMs = (url: string) => {
    if (PUSH_READ.test(url)) return PUSH_READ_TIMEOUT_MS;
    return COMPUTE_READ.test(url) ? transportTimeouts.computeReadMs : transportTimeouts.publishedReadMs;
  };

  /**
   * Signed reads (`setReadSigner`). A node that charges for a read names its
   * payer by a signature (GAS_CHAIN_BILLING.md, "Paying for your own reads").
   * The signer returns the headers that sign a read, or null to send it
   * unsigned; it decides which reads need it (none, while the node's `read`
   * price is 0). A read it fails to sign goes unsigned.
   */
  let readSigner: ((url: string) => Promise<Record<string, string> | null>) | null = null;

  function setReadSigner(signer: ((url: string) => Promise<Record<string, string> | null>) | null): void {
    readSigner = signer;
  }

  async function getText(
    url: string, signal?: AbortSignal, htmlIsError = false,
    budgetMs = readBudgetMs(url), headers: Record<string, string> = { accept: 'text/plain' },
  ): Promise<string | null> {
    if (readSigner) {
      const signed = await readSigner(url).catch(() => null);
      if (signed) headers = { ...headers, ...signed };
    }
    const started = performance.now();
    const startedAt = Date.now();
    /* GETs are idempotent, so one transport-only retry is safe. Under a long
       high-concurrency soak Windows can transiently exhaust a local socket and
       make fetch throw ENOBUFS before any request exists. Writes deliberately do
       not share this path: their acceptance can be ambiguous and they must never
       be replayed automatically.

       A `compute&slot=N` read does not share it either, and that exclusion is the
       point. It is the most expensive request this client makes, it is expensive
       precisely when the node is behind, and a bounded read with a blind retry
       behind it would DOUBLE the load on the one path that is struggling — worse
       than the unbounded read it replaced. One request, then the cheap published
       fallbacks in `readSlot`. */
    const compute = COMPUTE_READ.test(url);
    const tries = compute ? 1 : 2;
    // A compute read never hits the node's cache, and without `no-cache` the node still builds
    // the cache key: an ID over the process's whole published state (15-30 MB, thousands of
    // keys) on every read. Measured 2026-11-30: 134 -> 12 ms of server time per read, the body
    // byte-identical.
    const sent = compute ? { ...headers, 'cache-control': 'no-cache' } : headers;
    let res: Response | undefined;
    let transportError: unknown;
    for (let attempt = 0; attempt < tries; attempt += 1) {
      const bound = boundedSignal(budgetMs, signal);
      try {
        res = await fetch(url, { headers: sent, signal: bound.signal });
        break;
      } catch (error) {
        // The caller cancelling is definitive. The budget expiring is not: it is
        // this transport's own decision and it owns the recovery.
        if (signal?.aborted) throw signal.reason ?? error;
        if ((error as { name?: string })?.name === 'AbortError') throw error;
        if ((error as { name?: string })?.name === 'TimeoutError') {
          // A budget that expired is NOT retried, on any path. The node did not
          // answer inside it, so an immediate identical request is the same
          // request again against a node that is overloaded or gone -- the ENOBUFS
          // retry exists for a local socket failure before any request existed,
          // which is a different thing. Recovery decides what happens next.
          transportError = new ReadTimeoutError(url, budgetMs);
          break;
        }
        transportError = error;
        if (attempt + 1 < tries) await new Promise((resolve) => setTimeout(resolve, 100));
      } finally {
        bound.release();
      }
    }
    if (!res) {
      observeRead(url, started, startedAt,
        transportError instanceof ReadTimeoutError ? 'timeout' : 'error', null);
      throw transportError;
    }
    const balance = readObserver ? (res as BalanceTimedResponse)[BALANCE_READ_TIMING] : undefined;
    // 404 means the process has not published that key. That is a legitimate
    // "no value yet", not a failure.
    if (res.status === 404) {
      observeRead(url, started, startedAt, 'absent', 404, balance?.timing);
      return null;
    }
    if (!res.ok) {
      observeRead(url, started, startedAt,
        res.status === 429 ? '429' : res.status >= 500 ? '5xx' : 'error', res.status, balance?.timing);
      throw new NetworkError(`read failed: ${res.status}`, res.status);
    }
    const bodyStart = balance?.bodyLeg ? performance.now() : 0;
    const body = await res.text();
    if (balance?.bodyLeg) balance.bodyLeg.bodyMs = Math.round(performance.now() - bodyStart);
    const text = body.trim();
    // An HTML body at 200 is the node answering for a key the process never
    // published (its landing page, or a device's own `info`). It is "absent",
    // never a value to hand to JSON.parse.
    if (HTML_BODY.test(text)) {
      observeRead(url, started, startedAt, 'html200', res.status, balance?.timing);
      // A caller that must tell "never published" (404) from "not reached" asks
      // for the landing page as a failure. See `tokenBalance` in `game.ts`.
      if (htmlIsError) throw new NetworkError('read returned HTML at 200', res.status);
      return null;
    }
    observeRead(url, started, startedAt, text === '' ? 'absent' : 'ok', res.status, balance?.timing);
    return text;
  }

  /**
   * Live reads (`setLiveReads`). A process with a live head poller has its keys
   * read only when its head moves, at that head: `now/<key>?v=<slot>`. The
   * node ignores `v`; its cache shares one response per head between every
   * client on it. Off unless a page turns it on, so scripts and the swarm
   * read exactly as before.
   */
  let live: LiveHeads | null = null;
  const liveValues = new Map<string, { text: string | null; slot: number }>();
  const LIVE_VALUES_MAX = 4000;
  const isHtml200 = (err: unknown) => err instanceof NetworkError && /HTML at 200/.test(err.message);

  async function readHead(node: string, pid: string): Promise<number | null> {
    const text = await getText(`${clean(node)}/${pid}~process@1.0/now/at-slot`);
    const value = Number(String(text ?? '').trim());
    if (text === null || !/^\s*\d+\s*$/.test(text) || !Number.isSafeInteger(value)) return null;
    noteHead(`${clean(node)}|${pid}`, value);
    return value;
  }

  /** Turn live reads on (options) or off (null). A page does this once, at start. */
  function setLiveReads(options: { everyMs?: number; idleMs?: number } | null): void {
    live?.stop();
    liveValues.clear();
    live = options ? createLiveHeads({ readHead, ...options }) : null;
  }

  /**
   * Run `onChange(slot)` each time the process's head moves, polling it every
   * `everyMs` while the page is shown. One poller per process per page, however
   * many components watch it. Returns the unwatch. Turns live reads on.
   */
  function watchProcess(
    pid: string, onChange: (slot: number) => void,
    { node = HB_NODE, everyMs }: { node?: string; everyMs?: number } = {},
  ): () => void {
    if (!live) setLiveReads({});
    return live!.watch(clean(node), pid, onChange, everyMs === undefined ? {} : { everyMs });
  }

  async function readLive(
    node: string, pid: string, key: string, url: string,
    opts: { signal?: AbortSignal; htmlIsError?: boolean; timeoutMs?: number },
  ): Promise<string | null | undefined> {
    if (!live) return undefined;
    live.touch(clean(node), pid);
    const head = live.fresh(clean(node), pid);
    if (head === null) return undefined;
    const id = `${clean(node)}|${pid}|${key}`;
    const held = liveValues.get(id);
    if (held && held.slot === head) return held.text;
    let text: string | null;
    try {
      text = await getText(`${url}?v=${head}`, opts.signal, true, opts.timeoutMs);
    } catch (err) {
      // The landing page is "absent", and never held as a value.
      if (isHtml200(err) && !opts.htmlIsError) return null;
      throw err;
    }
    liveValues.delete(id);
    if (text !== null && text !== '') {
      liveValues.set(id, { text, slot: head });
      if (liveValues.size > LIVE_VALUES_MAX) liveValues.delete(liveValues.keys().next().value!);
    }
    return text;
  }

  /** Unsigned GET of a published state key. Free, and never prompts the wallet. */
  /**
   * A longer budget for a read that is genuinely big.
   *
   * `NOW_READ_TIMEOUT_MS` is sized for the published keys the app reads on the
   * hot path (p50 4 ms). A handful of keys are not that — the pinned `catalog`
   * fallback and `monsterindex` are large JSON constants read once and cached —
   * and a caller that knows it is asking for one of those raises its own budget
   * here rather than the default being loosened for everything.
   */
  async function readStateUnshared(
    key: string,
    opts: {
      process?: string; node?: string; signal?: AbortSignal; htmlIsError?: boolean;
      timeoutMs?: number;
    } = {},
  ): Promise<string | null> {
    const pid = opts.process ?? gameProcessForKey(key);
    const nodes = opts.node ? [opts.node] : HB_NODES;
    let first: unknown;
    for (const node of nodes) {
      try {
        const url = `${clean(node)}/${pid}~process@1.0/now/${key}`;
        const held = await readLive(node, pid, key, url, opts);
        if (held !== undefined) return held;
        // An absent `timeoutMs` leaves getText on its own per-URL budget.
        return await getText(url, opts.signal, opts.htmlIsError, opts.timeoutMs);
      } catch (err) {
        if ((err as any)?.name === 'AbortError') throw err;
        first = first ?? err;
      }
    }
    throw first instanceof Error ? first : new NetworkError('all nodes failed');
  }

  /**
   * The scheduler's head for a process: how many messages it has been given.
   * A scheduler read, not a compute, so it costs the process nothing. Null when
   * the answer is not an integer (an HTML body at 200 included).
   */
  async function readScheduledSlot(pid: string, node: string = HB_NODE): Promise<number | null> {
    const text = await getText(`${clean(node)}/${pid}~process@1.0/slot/current`);
    const value = Number(String(text ?? '').trim());
    return /^\s*\d+\s*$/.test(String(text ?? '')) && Number.isSafeInteger(value) ? value : null;
  }

  /** Cancelable reads keep their own request; other identical reads share in-flight work. */
  function readStateShared(key: string, opts: Parameters<typeof readStateUnshared>[1] = {}): Promise<string | null> {
    if (opts.signal) return readStateUnshared(key, opts);
    const identity = JSON.stringify([key, opts.process ?? gameProcessForKey(key),
      opts.node ? [clean(opts.node)] : HB_NODES, opts.timeoutMs ?? null,
      opts.htmlIsError ?? false,
    ]);
    return stateReads.read(identity, () => readStateUnshared(key, opts));
  }

  /**
   * Held reads (`setHoldReads`): a page polling a key never lets one bad poll
   * replace a good value. A read that fails (timeout, 5xx, network) or answers
   * something unusable (HTML at 200, an empty body, a partial JSON body) is
   * answered with the last good value instead: for a key that WAS published,
   * the landing page is the node or its proxy misbehaving, not the key going
   * away. Only a real 404 counts as absence, and only ABSENT_CONFIRMATIONS of
   * them in a row let the value go. With nothing held, every answer passes
   * through exactly as before (HTML at 200 is "absent"), so a first load still
   * says what it found.
   *
   * A value served in place of STALE_AFTER_MISSES or more polls in a row is
   * stale; `onReadsStale` tells a page when, so it can mark its data as old.
   * Off unless a page turns it on: scripts and the swarm see every answer.
   */
  let holding = false;
  const held = new Map<string, { text: string; at: number; misses: number; absents: number; tried: number }>();
  const HELD_MAX = 4000;
  const staleListeners = new Set<(since: number | null) => void>();
  let staleSince: number | null = null;
  let staleTimer: ReturnType<typeof setInterval> | null = null;

  function setHoldReads(on: boolean): void {
    holding = on;
    held.clear();
    noteStale();
  }

  /** When the oldest value now standing in for failed polls was read, or null when nothing is stale. */
  function readsStaleSince(): number | null {
    return staleSince;
  }

  /** Call `fn(since)` whenever staleness changes; returns the unsubscribe. */
  function onReadsStale(fn: (since: number | null) => void): () => void {
    staleListeners.add(fn);
    return () => { staleListeners.delete(fn); };
  }

  function noteStale(): void {
    const now = Date.now();
    let since: number | null = null;
    for (const entry of held.values()) {
      // A key nobody asks for any more is not what the page shows.
      if (entry.misses < STALE_AFTER_MISSES || now - entry.tried > STALE_FORGET_MS) continue;
      since = since === null ? entry.at : Math.min(since, entry.at);
    }
    if (since !== null && staleTimer === null) staleTimer = setInterval(noteStale, STALE_FORGET_MS / 4);
    if (since === null && staleTimer !== null) { clearInterval(staleTimer); staleTimer = null; }
    if (since === staleSince) return;
    staleSince = since;
    for (const fn of [...staleListeners]) { try { fn(since); } catch { /* a listener never breaks a read */ } }
  }

  const usable = (text: string, json: boolean) => {
    if (!json) return true;
    try { JSON.parse(text); return true; } catch { return false; }
  };

  async function heldRead(
    key: string, opts: NonNullable<Parameters<typeof readStateUnshared>[1]>, json: boolean,
  ): Promise<string | null> {
    if (!holding) return readStateShared(key, opts);
    const id = JSON.stringify([key, opts.process ?? gameProcessForKey(key), opts.node ? clean(opts.node) : '']);
    const prior = held.get(id);
    const stand = (absent: boolean) => {
      prior!.tried = Date.now();
      prior!.misses += 1;
      if (absent) prior!.absents += 1;
      if (prior!.absents >= ABSENT_CONFIRMATIONS) { held.delete(id); noteStale(); return null; }
      noteStale();
      return prior!.text;
    };
    let text: string | null;
    try {
      // Asked as an error so the landing page can be told from a 404 (null).
      text = await readStateShared(key, { ...opts, htmlIsError: true });
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') throw err;
      if (!prior) {
        if (isHtml200(err) && !opts.htmlIsError) return null;
        throw err;
      }
      return stand(false);
    }
    if (text !== null && text !== '' && usable(text, json)) {
      held.delete(id);
      held.set(id, { text, at: Date.now(), misses: 0, absents: 0, tried: Date.now() });
      if (held.size > HELD_MAX) held.delete(held.keys().next().value!);
      if (prior && prior.misses >= STALE_AFTER_MISSES) noteStale();
      return text;
    }
    if (!prior) return text;
    return stand(text === null);
  }

  function readState(key: string, opts: Parameters<typeof readStateUnshared>[1] = {}): Promise<string | null> {
    return heldRead(key, opts, false);
  }

  /**
   * Every key a process publishes, in ONE GET: `/now` as JSON, values exactly
   * as a per-key read returns them. For a page that needs most of a process's
   * keys at once. The monster market read its 1,730 listings one key at a
   * time, six in flight: 31 s on the live node. This read took 1.1 s
   * (2.2 MB, 0.37 MB gzipped). Null when no node answers with a JSON object.
   */
  async function readStateMap(
    opts: { process?: string; node?: string; signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<Record<string, unknown> | null> {
    const pid = opts.process ?? GAME_PROCESS;
    for (const node of opts.node ? [opts.node] : HB_NODES) {
      try {
        const text = await getText(`${clean(node)}/${pid}~process@1.0/now`, opts.signal, true,
          opts.timeoutMs ?? 30_000, { accept: 'application/json' });
        const map: unknown = text ? JSON.parse(text) : null;
        if (map && typeof map === 'object' && !Array.isArray(map)) return map as Record<string, unknown>;
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') throw err;
      }
    }
    return null;
  }

  async function readJSON<T>(
    key: string,
    opts: {
      process?: string; node?: string; signal?: AbortSignal; htmlIsError?: boolean;
      timeoutMs?: number;
    } = {},
  ): Promise<T | null> {
    const text = await heldRead(key, opts, true);
    if (text === null || text === '') return null;
    try {
      return JSON.parse(text) as T;
    } catch {
      return null;
    }
  }

  /**
   * Where phase timings go. Null by default, so the shipped app measures nothing
   * and logs nothing; a harness installs one. See
   * `backend/native/swarm/worker.mjs`, which forwards them into the run log.
   */
  let transportObserver: ((timing: TransportTiming) => void) | null = null;
  let scheduleGate: (() => Promise<void> | void) | null = null;

  /** Harness pacing, immediately before each POST; ordinary clients install no gate. */
  function setScheduleGate(gate: (() => Promise<void> | void) | null): void {
    scheduleGate = gate;
  }

  function setTransportObserver(
    fn: ((timing: TransportTiming) => void) | null,
  ): void {
    transportObserver = fn;
  }

  function observeTransport(timing: TransportTiming): void {
    if (!transportObserver) return;
    // Diagnostics must never be able to fail an action the scheduler has
    // already accepted.
    try { transportObserver(timing); } catch { /* observers never throw */ }
  }

  // These responses are emitted before a scheduler accepts the item, so trying
  // another configured route cannot duplicate it. Every other failure is either
  // terminal for this item or ambiguous and must not be replayed automatically.
  const SAFE_SCHEDULE_FALLBACK_STATUSES = new Set([404, 429]);

  let synchronousWriteLifecycle: WriteLifecycle | null = null;

  /**
   * Report the phases of writes started inside `body` to `sink`.
   *
   * The lifecycle is installed only for the synchronous call into `body` and is
   * captured by `sendProbed` before that transport's first await. It is removed
   * before this function awaits the returned promise. That narrow handoff is
   * what makes overlapping writes safe: no settling action leaves a global sink
   * behind for a later click to inherit.
   *
   * A transport started only after the high-level verb has awaited receives no
   * ambient lifecycle. Ordinary verbs start their one send synchronously; the
   * few multi-step verbs keep their high-level terminal state, and an absent
   * inner phase is safer than a phase attributed to another action.
   */
  async function withWritePhase<T>(
    sink: WritePhaseSink, body: () => Promise<T>,
    accepted?: (write: AcceptedWrite) => void,
  ): Promise<T> {
    const previous = synchronousWriteLifecycle;
    synchronousWriteLifecycle = { phase: sink, accepted };
    let result: Promise<T>;
    try {
      result = body();
    } finally {
      synchronousWriteLifecycle = previous;
    }
    return await result;
  }

  // The gas for a write's whole chain is held at the write (GAS_CHAIN_BILLING.md):
  // it signs a `Gas-Limit` from the node's estimate, and the node answers a write
  // the account cannot hold with a 402 (the top-up opens). A node that bills no
  // chains, or an estimate that cannot be read, changes nothing.
  async function withGasLimit(fields: Map<string, string>, node: string, pid: string): Promise<void> {
    if (fields.has('gas-limit')) return;
    const tag = await prepareGasLimit({ node, process: pid, action: fields.get('action') ?? null });
    if (tag) fields.set('gas-limit', tag.value);
  }

  async function sendMessage(options: Parameters<typeof scheduleMessage>[0]): Promise<Sent> {
    stateReads.clear();
    try { return await scheduleMessage(options); }
    // A write is what usually makes a key go away (a battle ends, a listing
    // fills), so after one the next read is taken as it comes, not held over.
    finally { stateReads.clear(); held.clear(); noteStale(); }
  }

  async function scheduleMessage({
    process: pid = GAME_PROCESS,
    tags = [],
    data = '',
    node,
    signal,
    onPhase,
    onRefused,
  }: {
    process?: string;
    tags?: Tag[];
    data?: string;
    node?: string;
    signal?: AbortSignal;
    onPhase?: WritePhaseSink;
    /** Called once per `hb-admission: busy` refusal; the same item is re-sent. */
    onRefused?: () => void;
  }): Promise<Sent> {
    const tEnter = performance.now();
    const wallet = getWallet();
    if (!wallet) throw new NetworkError('No Arweave wallet connected.');

    const fields = itemFields(tags);
    // Read the semantic Action from the same last-value-wins fields that are
    // signed. Looking at the original tag array can disagree on mixed-case
    // duplicates because HTTP header names are case-insensitive.
    const action = fields.get('action')?.toLowerCase() ?? null;
    await withGasLimit(fields, clean(node ?? HB_NODE), pid);

    const tSign = performance.now();
    // Everything above this line is local: building the item costs nothing and
    // commits to nothing. The wallet's dialog opens on the next line.
    onPhase?.('signing');
    const signed = await wallet.signDataItem({
      data,
      target: pid,
      tags: [...fields].map(([name, value]) => ({ name, value })),
    });
    const body = new Uint8Array(signed as ArrayBuffer);
    const tSigned = performance.now();
    // Approved. From here the write is the chain's problem, and a screen may
    // start showing that it is happening.
    onPhase?.('settling');

    const nodes = node ? [node] : HB_NODES;
    let first: unknown;
    for (const candidate of nodes) {
      // Before a request exists, cancellation is definitive. Once fetch starts,
      // even an AbortError is ambiguous: the server may have accepted the bytes
      // before the client stopped waiting for its response.
      if (signal?.aborted) throw new DOMException('The scheduling request was aborted.', 'AbortError');
      const url =
        `${clean(candidate)}/${pid}~process@1.0/schedule`;
      let res: Response;
      await scheduleGate?.();
      const tPost = performance.now();
      try {
        // A door refusal was never accepted: the same item is re-sent (admission.mjs).
        res = await postAdmitted(() => fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/ans104', 'accept-bundle': 'true' },
          body,
          signal,
        }), { signal, onRefused });
      } catch (err) {
        // Aborted while waiting out a refusal: nothing was in flight, so definitive.
        if (err instanceof AdmissionWaitAborted) throw new DOMException(err.message, 'AbortError');
        throw new AmbiguousWriteError(
          `The scheduling request to ${candidate} ended without a response.`, undefined, err,
        );
      }

      if (isAdmissionRefusal(res)) {
        throw new AdmissionRefusedError(`HyperBEAM ${candidate} refused the write: at its write limit.`);
      }
      // Refused for gas before it was scheduled. Not a reason to try another
      // node or to re-send: a top-up is what changes the answer.
      if (isGasRefusal(res)) {
        const account = await activeAddress().catch(() => null);
        throw announceGasRequired(await gasRequiredFrom(res, { node: candidate, account, process: pid }));
      }
      if (!res.ok) {
        let detail = res.headers.get('details') ?? '';
        if (!detail) {
          try { detail = (await res.text()).slice(0, 200); } catch { /* status is enough */ }
        }
        const message = `HyperBEAM ${res.status}: ${detail || res.statusText || 'schedule failed'}`;
        if (res.status === 408 || res.status === 409 || res.status >= 500) {
          throw new AmbiguousWriteError(message, res.status);
        }
        const rejected = new NetworkError(message, res.status);
        if (!SAFE_SCHEDULE_FALLBACK_STATUSES.has(res.status)) throw rejected;
        first = first ?? rejected;
        continue;
      }

      const tAccepted = performance.now();
      const rawSlot = res.headers.get('slot');
      const slot = rawSlot === null ? Number.NaN : Number(rawSlot);
      if (!Number.isSafeInteger(slot) || slot < 0) {
        throw new AmbiguousWriteError(
          `HyperBEAM accepted the message but returned an invalid slot (${rawSlot ?? 'missing'}).`,
          res.status,
        );
      }
      // Its change is seen on the next head, not the next tick.
      live?.floor(clean(candidate), pid, slot);
      return {
        slot,
        id: await signedItemId(body) || res.headers.get('id'),
        node: candidate,
        action,
        // buildMs is measured from the top of this function and sendMs to the
        // accepted response, so a node that had to be failed over is charged
        // here rather than disappearing between the phases.
        timing: {
          buildMs: tSign - tEnter,
          signMs: tSigned - tSign,
          postMs: tAccepted - tPost,
          sendMs: tAccepted - tEnter,
          bytes: body.byteLength,
        },
      };
    }
    throw first instanceof Error ? first : new NetworkError('all nodes rejected the write');
  }

  /**
   * Whether a computed slot emitted outbound messages, from the keys-only result
   * map (~100 bytes). Asked only of a node that does NOT deliver outboxes itself,
   * when the reply came from somewhere that does not say. Null when it cannot be
   * read; `shouldPushOutbox` then pushes, because there the push is the delivery.
   */
  async function slotEmitted(pid: string, node: string, slot: number): Promise<boolean | null> {
    try {
      return resultKeysHaveOutbox(await getText(`${clean(node)}/${slotResultPath(pid, slot)}`,
        undefined, false, undefined, { accept: 'application/json' }));
    } catch {
      return null;
    }
  }

  /**
   * How the gap between confirmation reads grows, for a HARNESS. The app never
   * sets this and polls at a flat `confirmIntervalMs`, exactly as before.
   *
   * A single tab polling every 750 ms is nothing. A hundred load-test wallets
   * doing it through every 30 s settlement are most of the node's read load, and
   * those reads are not free on the game process: each copies its whole state.
   * With a backoff the gap is multiplied by `factor` after every "not yet", up to
   * `maxIntervalMs`. The verdict is unchanged; only how often it is asked.
   */
  let confirmBackoff: { factor: number; maxIntervalMs: number } | null = null;

  function setConfirmBackoff(next: { factor: number; maxIntervalMs: number } | null): void {
    confirmBackoff = next && next.factor >= 1 && next.maxIntervalMs >= 0 ? { ...next } : null;
  }

  /**
   * One push. Never retried by anything in this file — see `deliverSlot`.
   *
   * Returns what the node did. On a node that delivers outboxes itself the
   * answer carries a receipt per outbox entry and `delivered` is their verdict,
   * never the status. On any other node the caller decides, because there the
   * status cannot.
   */
  async function pushSlot(
    slot: number,
    { process: pid = GAME_PROCESS, node = HB_NODE, signal }:
      { process?: string; node?: string; signal?: AbortSignal } = {},
  ): Promise<PushOutcome> {
    try {
      const delivers = await nodeDeliversOutboxes(clean(node));
      const res = await fetch(`${clean(node)}/${pid}~process@1.0/push&slot=${slot}&max-depth=0`, {
        signal, ...pushRequestInit(), ...(delivers ? { headers: SLOT_RESULT_HEADERS } : {}),
      } as RequestInit);
      const { delivered, notDelivering } = await pushVerdict(clean(node), res.status, await res.text(), delivers);
      return { responded: true, status: res.status, ok: res.ok, delivered, notDelivering };
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') throw err;
      return { responded: false, status: null, ok: false };
    }
  }

  /**
   * Push a slot ONCE and decide whether its outbox actually landed.
   *
   * The single push is not a budget choice, it is a correctness one. Re-pushing a
   * game slot is NOT idempotent and NOT a re-delivery guard: measured on the live
   * process, two re-pushes of an already-delivered slot took `totalsupply`
   * 233 -> 234 -> 235 and the owner's token balance 3 -> 4 -> 5, with no second
   * in-game deduction. `rune.lua`'s `Mint` credited unconditionally then
   * (it keeps a receipt per reference now) -- so every retry minted unbacked
   * Rune. The 3-attempt loop this replaces is what turned 80
   * deducted Rune into 224 minted Rune across 40 wallets in one soak (2.80x, 144
   * unbacked). A retry here is not a slower fix, it is a mint.
   *
   * The same reasoning covers `marketplace.ts`'s `OUTBOX_EXCHANGE_ACTIONS`: a
   * retried `Transfer`, `Swap` or `Liquidity.Remove` re-delivers a Credit-Notice
   * or a payout exactly the same way. One push, always.
   *
   * With a `confirm` read the push is not even awaited — the read says when the
   * tokens exist, typically ~10 s sooner than the push responds, and the socket
   * is left running because aborting it before the ~5–12 s point of no return is
   * what strands a withdrawal.
   */
  /**
   * Pushes this client has started and not yet seen finish.
   *
   * A confirmed delivery returns to its caller while the push socket is still
   * open, and that socket may still be doing work: whatever the slot's outbox
   * carries past the hop the confirmation read proves rides the same push. A
   * browser tab stays open and it finishes. A short-lived Node process does NOT
   * -- measured (when a withdrawal still had a second hop back to the game): the
   * harness exited the instant the balance moved and stranded it, the same shape
   * I1 saw when it aborted a push at 12 s.
   *
   * So any non-browser host — the swarm workers, verification scripts, anything
   * that calls `process.exit` — must await this before exiting.
   */
  const inFlightPushes = new Set<Promise<unknown>>();

  function pendingDeliveries(): Promise<void> {
    return Promise.allSettled([...inFlightPushes]).then(() => undefined);
  }

  async function deliverSlot(
    slot: number,
    {
      process: pid = GAME_PROCESS,
      node = HB_NODE,
      timeoutMs = transportTimeouts.deliveryMs,
      confirm,
      confirmTimeoutMs = transportTimeouts.deliveryMs,
      confirmIntervalMs = CONFIRM_INTERVAL_MS,
    }: DeliveryOptions = {},
  ): Promise<DeliveryResult> {
    const pushWindow = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : transportTimeouts.deliveryMs;
    const controller = new AbortController();
    // Deliberately not `unref`'d, and deliberately NOT the verdict window: see
    // `PUSH_SOCKET_CAP_MS`. Aborting at the verdict deadline is what killed the
    // delivery the caller was waiting for.
    const guard = setTimeout(() => controller.abort(), Math.max(pushWindow, PUSH_SOCKET_CAP_MS));
    // The cap alone must not keep a Node host alive for ten minutes: a real
    // socket already does that while it is open, and hosts await
    // `pendingDeliveries()` before exiting.
    (guard as { unref?: () => void }).unref?.();
    // Captured rather than awaited: when a confirmation read exists the verdict
    // must not wait on this socket, but whatever it eventually says is still
    // worth reporting on the failure path.
    const landed: { value: PushOutcome | null } = { value: null };
    const outcome = pushSlot(slot, { process: pid, node, signal: controller.signal })
      .catch((): PushOutcome => ({ responded: false, status: null, ok: false }))
      .then((result) => {
        clearTimeout(guard);
        landed.value = result;
        inFlightPushes.delete(outcome);
        return result;
      });
    inFlightPushes.add(outcome);

    if (!confirm) {
      // Nothing can prove the downstream effect, so the status is all there is.
      // This is the pre-existing contract and it is kept exactly: every caller
      // without a confirmation read (the fleet's settlement, the hunt, the
      // exchange verbs) sees a 200 from this node and is unaffected by the
      // `Rune.Withdraw` inversion described above. The caller still stops
      // WAITING at `pushWindow`; the socket carries on underneath.
      let verdictTimer: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([
        outcome,
        new Promise<PushOutcome>((resolve) => {
          verdictTimer = setTimeout(
            () => resolve({ responded: false, status: null, ok: false }), pushWindow);
        }),
      ]);
      clearTimeout(verdictTimer);
      // A delivering node's receipts are the verdict whatever the status says;
      // only a node without them is judged by `res.ok`.
      return {
        delivered: result.delivered ?? result.ok, confirmed: null, status: result.status, responded: result.responded,
        notDelivering: result.notDelivering === true,
      };
    }

    const budget = Number.isFinite(confirmTimeoutMs) && confirmTimeoutMs > 0
      ? confirmTimeoutMs : transportTimeouts.deliveryMs;
    let gap = Number.isFinite(confirmIntervalMs) && confirmIntervalMs >= 0
      ? confirmIntervalMs : CONFIRM_INTERVAL_MS;
    const backoff = confirmBackoff;
    const deadline = Date.now() + budget;
    let confirmed = false;
    // The push answering is the node saying the downstream slot has computed
    // (on a delivering node it returns once its chain has run), so it ends the
    // current gap once: the next read goes out then instead of up to a whole
    // interval later. Measured 2026-11-16 on token -> book deposits: the vault
    // had credited at p50 652 ms and the poll saw it 696 ms after that, half of
    // the 1,411 ms round trip. It only wakes a read early; the verdict is still
    // the read's, and a push that never answers changes nothing.
    let wake: Promise<void> | null = outcome.then(() => undefined);
    // The first read is immediate: the mint can already have landed while this
    // client was reading the slot's own reply.
    for (;;) {
      confirmed = await confirm().catch(() => false);
      if (confirmed) break;
      if (Date.now() + gap >= deadline) break;
      if (gap > 0) {
        const stop = new AbortController();
        const slept = pollWait(gap, stop.signal).catch(() => undefined);
        const woken = wake?.then(() => { wake = null; });
        await (woken ? Promise.race([slept, woken]) : slept);
        stop.abort();
      }
      if (backoff) gap = Math.max(gap, Math.min(backoff.maxIntervalMs, gap * backoff.factor));
    }

    // Whatever the verdict, the push is left alone. Confirmed, it has already
    // done its job; unconfirmed, aborting it is the one action that can turn a
    // late delivery into a stranded one.
    return {
      delivered: confirmed,
      confirmed,
      status: landed.value?.status ?? null,
      responded: landed.value?.responded ?? false,
      notDelivering: landed.value?.notDelivering === true,
    };
  }

  /**
   * How far the process has actually computed. This cached read does not request
   * new computation; its latency still depends on the node and current load.
   *
   * It is a RECOVERY signal only, and deliberately not on the happy path. It
   * names the last slot the node has already computed, so for a slot this client
   * just scheduled it is behind by construction — measured stale on 30 of 30
   * actions. Probing it before reading a reply therefore cannot answer the
   * question, cannot reduce the request count (both branches read the same
   * compute URL afterwards), and on a node running HyperBEAM's stock
   * `process_now_from_cache=false` it makes `now` COMPUTE, doubling the work of
   * every write. Its one real use is below: after a pull response is lost, this
   * says whether the computation nonetheless finished.
   */
  /**
   * The most recent computed head seen per node and process. A head only moves
   * forward, so a recent sighting is a safe lower bound for the late-reply
   * check, and a busy client (the swarm) almost never has to ask again.
   */
  const knownHeads = new Map<string, { at: number; seenAt: number }>();

  /** Forget every learned head and settle observation. For tests, and a node switch. */
  function resetReadObservations() {
    knownHeads.clear();
    resetSettleObservations();
  }

  function noteHead(key: string, at: number) {
    const known = knownHeads.get(key);
    if (!known || at >= known.at) knownHeads.set(key, { at, seenAt: Date.now() });
  }

  /** In-flight `now/at-slot` reads, one per process: every writer waiting on that head shares it. */
  const headReads = new Map<string, Promise<number | null>>();

  /**
   * The process's computed head. With `atLeast`, a head this transport already
   * saw at or past it answers without a read: a head only rises, so "computed
   * through slot N" never goes stale. Otherwise concurrent callers share one
   * read. Every write used to poll this on its own, ~1.7 reads a write
   * (2026-11-30, the swarm): the node's `/now` reads outweighed its slots.
   */
  async function computedSlot(
    pid: string, node: string, signal?: AbortSignal, atLeast?: number,
  ): Promise<number | null> {
    const key = `${clean(node)}|${pid}`;
    if (atLeast !== undefined) {
      const known = knownHeads.get(key);
      if (known && known.at >= atLeast) return known.at;
    }
    let reading = headReads.get(key);
    if (!reading) {
      reading = (async () => {
        try {
          const text = await getText(`${clean(node)}/${pid}~process@1.0/now/at-slot`);
          if (text === null || text.trim() === '') return null;
          const value = Number(text.trim());
          if (Number.isSafeInteger(value) && value >= 0) noteHead(key, value);
          return Number.isSafeInteger(value) && value >= 0 ? value : null;
        } catch {
          return null;
        }
      })().finally(() => headReads.delete(key));
      headReads.set(key, reading);
    }
    const value = await reading;
    throwIfCancelled(signal);
    return value;
  }

  async function publishedReply(
    pid: string, node: string, slot: number, signal?: AbortSignal,
  ): Promise<string | null> {
    try {
      const text = await getText(
        `${clean(node)}/${pid}~process@1.0/now/replies-${slot % REPLY_BUCKETS}`, signal);
      if (!text) return null;
      const data = (JSON.parse(text) as Record<string, unknown>)?.[String(slot)];
      return typeof data === 'string' && data !== '' ? data : null;
    } catch (err) {
      throwIfCancelled(signal, err);
      return null;
    }
  }

  /**
   * Read one slot's reply without confusing it with another player's result.
   *
   * The happy path is ONE request. HyperBEAM computation is pull-based, so
   * asking for this slot's own output both triggers the computation and returns
   * the reply; there is nothing useful to ask first (see `computedSlot`).
   *
   * Everything after that first request is recovery, and recovery is bounded:
   * exponential backoff against a hard deadline, so a node returning 5xx costs
   * ~25 s and ~a dozen requests rather than ~110 s and ~128. The uncomputed slot
   * is never pulled a second time — the cheap cached head is polled instead, and
   * the result is re-read only once the node says the slot is complete.
   *
   * A write is never retried here. This function only ever READS; when it gives
   * up it throws `NetworkError`, and `send` converts that into the durable
   * `AcceptedWriteError`/`OutboxDeliveryError` contracts.
   */
  async function readSlot<T>(
    slot: number, options: ReadSlotOptions = {},
  ): Promise<T> {
    return (await readSlotResult<T>(slot, options)).value;
  }

  /**
   * `readSlot`, plus whether the slot emitted outbound messages: `true`/`false`
   * when the reply came from the bundled compute read, `null` when it came from
   * the published reply ring, which does not say. See `slot-result.mjs`.
   *
   * `withOutbox` skips the ring when the head has just reached the slot: the
   * compute read is then a cache hit costing the same one request, and it says
   * whether to push, where the ring cannot (an unknown outbox is not pushed).
   * A slot the head is far past is never read this way (`LATE_REPLY_SLOTS`).
   */
  async function readSlotResult<T>(
    slot: number,
    {
      process: pid = GAME_PROCESS, node = HB_NODE,
      // Head polls are cached reads, so the gap stays short: a reply that lands
      // between two polls is seen within 2 s, not 4-8 s later.
      attempts = 16 + Math.ceil(Math.max(0, transportTimeouts.replyMs - 25_000) / 2_000),
      delayMs = 500, maxDelayMs = 2_000, timeoutMs = transportTimeouts.replyMs,
      settleHeadMs = 1_200, lateAfterSlots = LATE_REPLY_SLOTS,
      signal, onAttempt, withOutbox = false,
    }: ReadSlotOptions & { withOutbox?: boolean } = {},
  ): Promise<{ value: T; outbox: boolean | null; late?: boolean }> {
    throwIfCancelled(signal);
    const url = `${clean(node)}/${slotResultPath(pid, slot)}`;
    const pollAttempts = Number.isSafeInteger(attempts) && attempts > 0 ? attempts : 1;
    const baseWaitMs = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
    const capWaitMs = Number.isFinite(maxDelayMs) && maxDelayMs > 0
      ? Math.max(baseWaitMs, maxDelayMs) : baseWaitMs;
    const budgetMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;
    let lastError: Error | null = null;

    // THE BUDGET STARTS HERE, BEFORE THE FIRST REQUEST.
    //
    // It used to start when recovery began, on the reasoning that a slow compute
    // read should not eat the budget meant to rescue it. But that read was the
    // UNBOUNDED one, so `timeoutMs = 25_000` documented a 25 s ceiling that a
    // 46 s compute pull blew through before the clock even started -- and then
    // opened 25 s more. Now the compute read has its own budget
    // (`COMPUTE_READ_TIMEOUT_MS`) and this one bounds the whole read, which is
    // what a caller holding a button down actually needs.
    const deadline = budgetMs > 0 ? Date.now() + budgetMs : Number.POSITIVE_INFINITY;
    const remainingMs = () => deadline - Date.now();

    const parseReply = (text: string): T => {
      try {
        return JSON.parse(text) as T;
      } catch {
        return text as unknown as T;
      }
    };

    type Found = { found: false } | { found: true; value: T; outbox: boolean | null };
    const readReply = async (): Promise<Found> => {
      onAttempt?.();
      let text: string | null;
      try {
        text = await getText(url, signal, false, undefined, SLOT_RESULT_HEADERS);
      } catch (err) {
        // 410: the slot is at or below the head and no longer stored, and the
        // node refuses to rebuild it. Asking again cannot change that, so it is
        // the same case as a late slot: reconcile from published state.
        if (err instanceof NetworkError && err.status === 410) {
          throw new LateReplyError(slot, knownHeads.get(`${clean(node)}|${pid}`)?.at ?? slot);
        }
        throw err;
      }
      const result = parseSlotResult(text);
      if (result.reply === null) return { found: false };
      return { found: true, value: parseReply(result.reply), outbox: result.outbox };
    };

    // Only once the head is known to be at or past this slot: before that the
    // bucket cannot hold it, and the compute read is what drives the head.
    const readPublished = async (): Promise<Found> => {
      const text = await publishedReply(pid, node, slot, signal);
      return text === null ? { found: false } : { found: true, value: parseReply(text), outbox: null };
    };
    const done = (r: Found & { found: true }) => ({ value: r.value, outbox: r.outbox });

    // ONE compute read, never a loop. The head is at or past this slot, so the
    // node either has it stored (a cache hit) or answers 410 (not stored, and it
    // will not rebuild it). Neither answer changes if it is asked again, and on
    // an older node a repeated read of a passed slot is a replay on the
    // process's only worker. The ring is asked first because it is free.
    const readCachedReply = async (): Promise<{ value: T; outbox: boolean | null }> => {
      const published = await readPublished();
      if (published.found) return done(published);
      throwIfCancelled(signal);
      try {
        const reply = await readReply();
        if (reply.found) return done(reply);
        lastError = null;
      } catch (err) {
        throwIfCancelled(signal, err);
        if (err instanceof LateReplyError) throw err;
        lastError = err instanceof Error ? err : new NetworkError(String(err));
      }
      // Carries `cause` for the same reason the final throw below does: a read that
      // ran out of budget is reconciled from published state, not reported as a
      // failed action. See `unchasedReply`.
      const cachedFailure = new NetworkError(lastError
        ? `Could not read the cached reply for slot ${slot}: ${lastError.message}.`
        : `The process completed slot ${slot}, but its reply is not available.`,
      );
      if (lastError) (cachedFailure as Error & { cause?: unknown }).cause = lastError;
      throw cachedFailure;
    };

    // SETTLE THE HEAD BEFORE ADDRESSING THE SLOT.
    //
    // This used to go straight to the compute read below, on the reasoning that
    // the read both triggers the computation and returns it, so probing the head
    // first could only cost a round trip. The reasoning was right about the
    // request count and wrong about what the two requests DO.
    //
    // `compute&slot=N` for a slot the head has not reached is served off a path
    // with no live worker behind it, and `priv` — where the Luerl globals live —
    // is not cached. `dev_lua` re-enters `init` and the handler runs against a
    // complete `base` and an empty `Players`: the caller's own record is minted
    // from nothing, its Rune and Gold are gone, its `joinedAt` is rewritten, and
    // a wallet that already swore an oath swears it again. Nothing errors, so the
    // reply this function returns looks entirely ordinary. Measured five times out
    // of five on a fresh process; see `slot-settle.mjs`.
    //
    // `now/at-slot` is what makes the process compute to the head THROUGH the
    // live worker, so the work moves under that request instead of being added to
    // it, and the compute read after it is a cache hit. `budgetMs` is the same
    // wall-clock budget recovery gets: past it, read the slot anyway — a read
    // that races is still better than an action that never returns, and the
    // recovery path below still covers a lost response.
    // BOUNDED HARD, and the bound is the interesting part.
    //
    // The head advances on its own only while the process has a live worker, and
    // on this node that is NOT true for the app's own writes: measured on a fresh
    // process, `now/at-slot` sat one slot behind for the full 25 s while nothing
    // else read it. The deploy tooling's httpsig-scheduled writes do advance, in
    // ~350 ms; these ANS-104 items do not. So on today's node this settle is a
    // cheap ATTEMPT, not a guarantee, and it must never become the action's cost.
    //
    // `settleHeadMs` is therefore about one round trip's worth of patience, not
    // the recovery budget: if the head is going to move on its own it has already
    // moved, and if it is not, waiting longer buys a slower action and the same
    // read. Returning null here is not an error — the compute read below still
    // runs, exactly as it always did.
    //
    // And `settleHeadIfUseful` is what keeps it from being a flat tax: it stops
    // probing a process whose head has never once arrived, and re-probes every so
    // often in case the node changes under us. Measured per action against a
    // fresh process on this node: 1.90 s with no settle, 3.23 s probing every
    // action, 1.98 s with this. The moment the head does advance for these
    // writes, the probe stays on and the race is gone.
    // NEVER REPLAY A SLOT JUST TO READ ITS REPLY. If the process is already well
    // past this slot, the reply is no longer a cache hit: the node would rebuild
    // it from the last snapshot on the process's only worker, and every write to
    // that process would wait behind the rebuild. Skip it and let the caller take
    // the outcome from published state, which is what it would reconcile from
    // on a timeout anyway. A head seen in the last second is reused, so a busy
    // client pays nothing extra; otherwise this is one cached `now/at-slot`.
    const headKey = `${clean(node)}|${pid}`;
    const tooLate = (at: number | null) => lateAfterSlots > 0 && at !== null
      && at - slot > lateAfterSlots;
    let headNow: number | null = null;
    if (lateAfterSlots > 0) {
      const known = knownHeads.get(headKey);
      headNow = known && Date.now() - known.seenAt < KNOWN_HEAD_FRESH_MS
        ? known.at : await computedSlot(pid, node, signal);
      if (headNow !== null && tooLate(headNow)) {
        const published = await readPublished();
        if (published.found) return { ...done(published), late: true };
        throw new LateReplyError(slot, headNow);
      }
    }

    // A head already at or past this slot IS settled; probing it again would be
    // a second read of the same number.
    // The head just read for the late check is settle's first reading, so the
    // two together still cost at most settle's own bounded number of reads.
    let firstReading = headNow;
    let settled = headNow !== null && headNow >= slot ? headNow : null;
    if (settled === null) settled = await settleHeadIfUseful(`${clean(node)}|${pid}`, {
      readHead: () => {
        if (firstReading !== null) {
          const reading = firstReading;
          firstReading = null;
          return Promise.resolve(reading);
        }
        return computedSlot(pid, node, signal, slot);
      },
      slot,
      attempts: 4,
      delayMs: 150,
      maxDelayMs: 400,
      budgetMs: Math.min(settleHeadMs, budgetMs > 0 ? budgetMs : settleHeadMs),
      isCancelled: () => signal?.aborted === true,
    });
    throwIfCancelled(signal);

    if (!withOutbox && settled !== null && settled >= slot) {
      const published = await readPublished();
      if (published.found) return done(published);
    }

    // The one request the happy path needs. Pull this accepted slot immediately,
    // exactly once: it is both the request for computation and the read of it.
    try {
      const reply = await readReply();
      if (reply.found) return done(reply);
      lastError = null;
    } catch (err) {
      throwIfCancelled(signal, err);
      if (err instanceof LateReplyError) {
        const published = await readPublished();
        if (published.found) return { ...done(published), late: true };
        throw err;
      }
      lastError = err instanceof Error ? err : new NetworkError(String(err));
      // OUT OF BUDGET IS NOT OUT OF LUCK -- AND IT IS NOT A REASON TO ASK AGAIN.
      //
      // The node keeps computing this slot after the client stops listening, so a
      // timed-out pull has lost the OBSERVATION and nothing else. Re-issuing it
      // would put a second expensive request on a worker that is already behind,
      // which is exactly what a timeout must not turn into. So the reply is looked
      // for where it is cheap: the published ring, p50 4 ms, which holds the exact
      // bytes the compute read would have returned. A miss here is not a failure
      // either -- the head polling below is cheap too, and the ring is tried again
      // once the head says the slot is done.
      if (err instanceof ReadTimeoutError) {
        const published = await readPublished();
        if (published.found) return done(published);
      }
    }

    // A lost HTTP response does not mean computation failed. Poll only the cached
    // head, then read the result again after the slot is known to be complete.
    let waitedMs = 0;
    let nextWaitMs = baseWaitMs;
    for (let i = 0; i < pollAttempts; i++) {
      throwIfCancelled(signal);
      if (i > 0) {
        const left = remainingMs();
        if (left <= 0) break;
        const pause = Math.min(nextWaitMs, left);
        if (pause > 0) {
          await abortableDelay(pause, signal);
          waitedMs += pause;
        }
        nextWaitMs = capWaitMs > 0 ? Math.min(capWaitMs, nextWaitMs * 2) : 0;
      }
      const at = await computedSlot(pid, node, signal, slot);
      // Recovery found the slot computed -- but if the head has since moved far
      // past it, the "cached" re-read is a replay too.
      if (at !== null && tooLate(at)) throw new LateReplyError(slot, at);
      if (at !== null && at >= slot) return readCachedReply();
      if (remainingMs() <= 0) break;
    }

    const waited = (waitedMs / 1000).toFixed(1);
    // The `cause` is what lets a caller tell a read this transport GAVE UP on from
    // one that genuinely failed: `AcceptedWriteError` looks through it (see
    // `unchasedReply`) so a timed-out reply is reconciled from published state
    // instead of reported to a player as a failed action.
    const failure = new NetworkError(lastError
      ? `Could not read the reply for slot ${slot} after one compute request and `
        + `${waited}s of cached recovery polling: ${lastError.message}. `
        + 'The message was scheduled, so this is a read problem rather than a lost action.'
      : `No reply for slot ${slot} after one compute request and ${waited}s of cached recovery `
        + 'polling. The message was scheduled and is durable, so do not submit it again.',
    );
    if (lastError) (failure as Error & { cause?: unknown }).cause = lastError;
    throw failure;
  }

  /**
   * Responses that prove the node never got as far as scheduling the item, so the
   * write may safely be re-signed onto the legacy path.
   *
   * Only "this route is not here". Not 400: a malformed-item refusal and a
   * refusal raised after the item was accepted are the same status, and replaying
   * an accepted game action is the one failure this transport will not risk — a
   * second swear, a second berry, a second loot box. Anything outside this set is
   * reported as ambiguous and reconciled.
   */
  const COMPOSED_UNSUPPORTED_STATUSES = new Set([404, 405, 501]);

  function composedFlagDefault(): boolean {
    return COMPOSED_FLAG.includes(
      String((env as Record<string, unknown>).VITE_HB_COMPOSED_PUSH ?? '').toLowerCase());
  }

  let composedWrites = composedFlagDefault();
  let composedUnsupported = false;

  /**
   * Turn the composed one-request write on or off for this session.
   *
   * `null` restores the build-time default, `VITE_HB_COMPOSED_PUSH=1`. OFF is the
   * default: the composed form has to be verified against the node a given
   * deployment actually runs, and the cost of guessing wrong is every write
   * failing, so it ships dark and is switched on deliberately — per build with the
   * env var, per session with this, or per write with `SendOptions.composed`.
   *
   * A node that answers the composed route 404/405/501 switches it off by itself
   * for the rest of the session, and the write that discovered this completes on
   * the legacy path rather than failing. Switching it back on clears that
   * observation, so a node that has since been upgraded can be picked up.
   */
  function setComposedWrites(on: boolean | null): void {
    composedWrites = on === null ? composedFlagDefault() : on;
    if (composedWrites) composedUnsupported = false;
  }

  /** Whether the next write will take the composed path. */
  function composedWritesEnabled(): boolean {
    return composedWrites && !composedUnsupported;
  }

  /**
   * Sign one item and take its reply from the same response.
   *
   * Every failure exit keeps the durable-write contracts the legacy path
   * established, and for the same reason: after the POST has begun, acceptance is
   * ambiguous and the item must never be replayed.
   *
   *   - 404/405/501: the node has no composed route. `ComposedUnsupportedError`,
   *     and `sendProbed` re-signs onto the legacy path.
   *   - no response, 408/409/5xx: `AmbiguousWriteError` — reconcile, never retry.
   *   - a response with a slot but no readable reply: the write is scheduled AND
   *     computed, so the reply is read by slot (one `readSlot`, which prefers the
   *     published ring) and only a failure there becomes `AcceptedWriteError`.
   */
  async function composedWrite<T>({
    pid, tags, data, node, signal, onPhase, readOptions, onAttempt, timeoutMs, onRefused,
  }: {
    pid: string; tags: Tag[]; data: string; node?: string; signal?: AbortSignal;
    onPhase?: WritePhaseSink;
    readOptions?: Omit<ReadSlotOptions, 'process' | 'node' | 'signal'>;
    onAttempt?: () => void;
    timeoutMs?: number;
    /** Called once per `hb-admission: busy` refusal; the same item is re-sent. */
    onRefused?: () => void;
  }): Promise<{ sent: Sent | null; reply: T }> {
    const tEnter = performance.now();
    const wallet = getWallet();
    if (!wallet) throw new NetworkError('No Arweave wallet connected.');
    const fields = itemFields(tags);
    // Part of the proven composed shape: the push delivers to THIS process rather
    // than walking an outbox target. See `throughput-push.mjs`.
    if (!fields.has('subject')) fields.set('subject', 'self');
    const action = fields.get('action')?.toLowerCase() ?? null;
    const candidate = clean(node ?? HB_NODE);
    await withGasLimit(fields, candidate, pid);

    const tSign = performance.now();
    // Everything above this line is local and commits to nothing.
    onPhase?.('signing');
    const signed = await wallet.signDataItem({
      data, target: pid, tags: [...fields].map(([name, value]) => ({ name, value })),
    });
    const body = new Uint8Array(signed as ArrayBuffer);
    const tSigned = performance.now();
    onPhase?.('settling');

    // Before a request exists, cancellation is definitive.
    if (signal?.aborted) throw new DOMException('The composed write was aborted.', 'AbortError');
    await scheduleGate?.();
    const budget = Number.isFinite(timeoutMs) && (timeoutMs as number) > 0
      ? (timeoutMs as number) : Math.max(COMPOSED_WRITE_TIMEOUT_MS, transportTimeouts.replyMs);
    const tPost = performance.now();
    let res: Response;
    let text = '';
    try {
      // A door refusal was never accepted: the same item is re-sent (admission.mjs).
      // Each attempt has the whole budget; the refusals' waits have their own.
      res = await postAdmitted(async () => {
        const bound = boundedSignal(budget, signal);
        try {
          const attempt = await fetch(`${candidate}/${pid}~process@1.0/${COMPOSED_PUSH_PATH}`, {
            method: 'POST',
            headers: { 'content-type': 'application/ans104', 'accept-bundle': 'true' },
            body,
            signal: bound.signal,
          });
          text = await attempt.text();
          return attempt;
        } finally {
          bound.release();
        }
      }, { signal, onRefused });
    } catch (err) {
      if (err instanceof AdmissionWaitAborted) throw new DOMException(err.message, 'AbortError');
      if (signal?.aborted) throw signal.reason ?? err;
      throw new AmbiguousWriteError(
        `The composed write to ${candidate} ended without a response.`, undefined, err,
      );
    }

    if (isAdmissionRefusal(res)) {
      throw new AdmissionRefusedError(`HyperBEAM ${candidate} refused the write: at its write limit.`);
    }
    if (isGasRefusal(res)) {
      const account = await activeAddress().catch(() => null);
      throw announceGasRequired(parseGasRequired(res, { node: candidate, account, process: pid, body: text }));
    }
    if (!res.ok) {
      let detail = res.headers.get('details') ?? '';
      if (!detail) detail = text.slice(0, 200);
      const message =
        `HyperBEAM ${res.status}: ${detail || res.statusText || 'composed write failed'}`;
      if (COMPOSED_UNSUPPORTED_STATUSES.has(res.status)) {
        composedUnsupported = true;
        throw new ComposedUnsupportedError(message, res.status);
      }
      if (res.status === 408 || res.status === 409 || res.status >= 500) {
        throw new AmbiguousWriteError(message, res.status);
      }
      throw new NetworkError(message, res.status);
    }

    const rawSlot = res.headers.get('slot');
    const parsedSlot = rawSlot === null ? Number.NaN : Number(rawSlot);
    const slot = Number.isSafeInteger(parsedSlot) && parsedSlot >= 0 ? parsedSlot : null;
    // A composed write has no separate read phase, so the whole wait is charged
    // to the POST — which is where it was spent. `readMs` staying absent is how a
    // composed write is told apart from a legacy one in the timing stream.
    const sent: Sent | null = slot === null ? null : {
      slot,
      id: await signedItemId(body) || res.headers.get('id'),
      node: candidate,
      action,
      timing: {
        buildMs: tSign - tEnter,
        signMs: tSigned - tSign,
        postMs: performance.now() - tPost,
        sendMs: performance.now() - tEnter,
        bytes: body.byteLength,
      },
    };

    const value = composedReplyData(text, res.headers.get('content-type'));
    if (value !== null && value !== '') {
      let reply: T;
      try { reply = JSON.parse(value) as T; } catch { reply = value as unknown as T; }
      return { sent, reply };
    }

    // The node took the composed request and answered something no reply can be
    // read out of. The action is scheduled and computed; only the observation is
    // missing. So read it by slot — and stop using the composed form, because a
    // reply this client cannot parse is not a shape to keep sending.
    composedUnsupported = true;
    if (slot === null) {
      throw new AmbiguousWriteError(
        `The composed write to ${candidate} returned neither a reply nor a slot.`, res.status,
      );
    }
    try {
      return {
        sent,
        reply: await readSlot<T>(slot, {
          process: pid, node: candidate, signal, ...readOptions, onAttempt,
        }),
      };
    } catch (cause) {
      throw new AcceptedWriteError({ slot, action, cause });
    }
  }

  /**
   * One signed write, from tags to computed reply.
   *
   * The phase timings are collected into `probe` rather than returned, because
   * every failure exit of this function is a durable-write contract that callers
   * already handle, and none of them may grow an extra field. `send` owns the
   * probe and reports it once, on every path.
   */
  async function sendProbed<T>(
    tags: Tag[],
    { data = '', process: pid = GAME_PROCESS, node, signal, readOptions, deliveryOptions,
      requiredOutbox, onSent, composed }: SendOptions<T> = {},
    probe: { sent?: Sent; attempts: number; readMs?: number; pushMs?: number; reply?: T; refusals?: number },
  ): Promise<T> {
    // Captured HERE, synchronously, before the first await. The ambient lifecycle
    // is removed as soon as the caller's verb returns its promise, so another
    // write can never inherit this one while it settles.
    const lifecycle = synchronousWriteLifecycle;
    const onPhase = lifecycle?.phase;
    const signedScope = currentSignedScope();
    const signed = (sent: Sent) => {
      try { signedScope?.({ process: pid, slot: sent.slot, id: sent.id, node: sent.node }); }
      catch { /* an observer never fails a write */ }
    };
    let reply: T | undefined;
    let readError: unknown;
    const countAttempt = () => { probe.attempts++; };
    const onRefused = () => { probe.refusals = (probe.refusals ?? 0) + 1; };

    // ONE REQUEST, WHEN THE FLAG IS ON AND THE ACTION CAN TAKE IT.
    //
    // `/push` walks the new slot's outbox itself, so a composed write needs no
    // second push. A write with a confirm read (`requiredOutbox`) stays on the
    // legacy sequence: the push's HTTP status is NOT the verdict -- 500 means the
    // delivery ran (see `deliverSlot`) -- so one composed response cannot be read
    // as both "the reply" and "the mint landed".
    const wantsOutbox = requiredOutbox !== undefined && requiredOutbox !== false;
    if ((composed ?? composedWritesEnabled()) && !wantsOutbox) {
      try {
        const done = await composedWrite<T>({
          pid, tags, data, node, signal, onPhase, readOptions, onAttempt: countAttempt, onRefused,
        });
        if (done.sent) {
          probe.sent = done.sent;
          try { lifecycle?.accepted?.({ process: pid, slot: done.sent.slot }); }
          catch { /* an observer never fails a write */ }
          try { onSent?.({ slot: done.sent.slot, node: done.sent.node, id: done.sent.id }); }
          catch { /* an observer never fails a write */ }
          signed(done.sent);
        }
        probe.reply = done.reply;
        return done.reply;
      } catch (error) {
        // ONLY "this node has no composed route" falls through. Nothing was
        // scheduled in that case, so re-signing onto the legacy path below cannot
        // duplicate the action -- it costs one extra signature, once per session,
        // and then `composedWritesEnabled()` is false and nobody pays it again.
        // Every other failure is already a durable-write contract and is rethrown
        // as-is, because after the POST begins acceptance is ambiguous.
        if (!(error instanceof ComposedUnsupportedError)) throw error;
      }
    }

    const sent = await sendMessage({ process: pid, tags, data, node, signal, onPhase, onRefused });
    probe.sent = sent;
    try { lifecycle?.accepted?.({ process: pid, slot: sent.slot }); }
    catch { /* an observer never fails a write */ }
    try { onSent?.({ slot: sent.slot, node: sent.node, id: sent.id }); } catch { /* an observer never fails a write */ }
    signed(sent);
    const tRead = performance.now();
    let emitted: boolean | null = null;
    let late = false;
    try {
      ({ value: reply, outbox: emitted, late = false } = await readSlotResult<T>(sent.slot, {
        process: pid, node: sent.node, signal, ...readOptions, onAttempt: countAttempt,
        withOutbox: true,
      }));
    } catch (error) {
      readError = error;
      late = error instanceof LateReplyError;
    }
    probe.readMs = performance.now() - tRead;

    // A computed slot's reply is permanent and content-addressed: once the node
    // has computed slot N, reading it again is a cached GET that costs ~30 ms.
    // So a failed first read does NOT mean the action failed. It means the read
    // budget ran out first -- because the compute had not finished inside it, or
    // because a busy client spent the budget on its own event loop rather than
    // on the network. The write itself is already durable at this point; the
    // slot number in hand proves the scheduler accepted it.
    //
    // Reporting that as a failure is the dangerous outcome, not the slow one: a
    // caller told "it failed" will offer a retry, and these actions are not
    // replayable. Swearing a faction is refused a second time, a loot box is
    // already spent, a berry is already eaten. This was observed live -- a
    // faction swear applied on-chain while the UI reported failure.
    //
    // So spend one more patient read before giving up. It runs only on the error
    // path, and it is the difference between a slow success and a false failure.
    if (readError !== undefined && !(readError instanceof LateReplyError)) {
      try {
        ({ value: reply, outbox: emitted } = await readSlotResult<T>(sent.slot, {
          process: pid,
          node: sent.node,
          signal,
          ...readOptions,
          attempts: 16 + Math.ceil(Math.max(0, transportTimeouts.replyRecoveryMs - 30_000) / 2_000),
          delayMs: 1_000,
          maxDelayMs: 2_000,
          timeoutMs: transportTimeouts.replyRecoveryMs,
          onAttempt: countAttempt,
          withOutbox: true,
        }));
        readError = undefined;
      } catch (error) {
        // Keep the ORIGINAL readError: it describes why the first, normally
        // sized read failed, which is the more useful diagnosis.
        if (error instanceof LateReplyError) late = true;
      }
      // The recovery read is part of what the caller waited for, so it belongs
      // in readMs. Leaving it out would report the patient path as the fast one.
      probe.readMs = performance.now() - tRead;
    }

    // THE RULE: a result KNOWN to carry outbound messages is pushed, once. The
    // reply read says whether it does. No per-action list: a handler that starts
    // emitting is pushed the day it starts. What an UNKNOWN outbox (a reply from
    // the ring, a late slot, no reply) gets depends on the node
    // (`slot-result.mjs`):
    //
    // - One that delivers outboxes itself sends it anyway, so it is not pushed
    //   and no read is spent finding out -- except for a caller whose confirm
    //   read judges this result (`requiredOutbox`): its push is the wait for
    //   that confirmation.
    // - On any other node the push IS the delivery: the keys-only read answers
    //   (never for a LATE slot, which that node would replay), and a slot it
    //   cannot answer for is pushed.
    //
    // `requiredOutbox` never pushes a result that said it emitted nothing. It
    // says the caller's `deliveryOptions.confirm` read applies to this result --
    // a confirm that proves a fleet open, say, must not judge a lobby send.
    const confirmable = requiredOutbox === true || requiredOutbox === 'always'
      || (typeof requiredOutbox === 'function' && readError === undefined
        && requiredOutbox(reply as T));
    /* A handler that refused but still emitted (a DAO sweep) did not complete. */
    const handlerRejected = readError === undefined && reply !== null && typeof reply === 'object'
      && 'error' in reply && Boolean((reply as { error?: unknown }).error);
    const delivers = await nodeDeliversOutboxes(clean(sent.node));
    if (!delivers && emitted === null && !late) emitted = await slotEmitted(pid, sent.node, sent.slot);
    if (delivers ? emitted === true || (emitted === null && confirmable) : shouldPushOutbox(emitted)) {
      const { confirm, ...bounds } = (typeof deliveryOptions === 'function'
        ? deliveryOptions(reply) : deliveryOptions) ?? {};
      // Delivery is independent of reading the local reply. In particular, a
      // cached-read timeout must not silently strand a withdrawal's mint request.
      const tPush = performance.now();
      const delivery = await deliverSlot(sent.slot, {
        process: pid, node: sent.node, ...bounds, ...(confirmable && confirm ? { confirm } : {}),
      });
      probe.pushMs = performance.now() - tPush;
      // A failed push is an undelivered message only when there was one to
      // deliver: a result known to carry one, or a caller that says it does.
      if (!delivery.delivered && (emitted === true || confirmable)) {
        throw new OutboxDeliveryError({
          slot: sent.slot, action: sent.action ?? 'unknown',
          completed: readError === undefined && !handlerRejected, handlerRejected,
          cause: readError ?? (handlerRejected ? reply : undefined),
          pushStatus: delivery.status, confirmed: delivery.confirmed, notDelivering: delivery.notDelivering,
        });
      }
    }

    if (readError !== undefined) {
      throw new AcceptedWriteError({ slot: sent.slot, action: sent.action, cause: readError });
    }
    probe.reply = reply;
    return reply as T;
  }

  async function send<T>(tags: Tag[], options: SendOptions<T> = {}): Promise<T> {
    stateReads.clear();
    try { return await sendObserved<T>(tags, options); }
    finally { stateReads.clear(); }
  }

  async function sendObserved<T>(tags: Tag[], options: SendOptions<T> = {}): Promise<T> {
    if (!transportObserver) return sendProbed<T>(tags, options, { attempts: 0 });

    const started = performance.now();
    const t0 = Date.now();
    const probe: { sent?: Sent; attempts: number; readMs?: number; pushMs?: number; reply?: T; refusals?: number } = {
      attempts: 0,
    };
    // A write that failed is the measurement that matters most during a node
    // outage: it is the only record that the node was unreachable at that
    // moment, and dropping it would make an outage look like a gap in the data
    // rather than a run of failures.
    const report = (ok: boolean, error?: unknown) => {
      const t = probe.sent?.timing;
      const pid = options.process ?? GAME_PROCESS;
      const action = probe.sent?.action ?? null;
      observeTransport({
        action,
        slot: probe.sent?.slot ?? (error instanceof AcceptedWriteError || error instanceof OutboxDeliveryError ? error.slot : null),
        node: probe.sent?.node ?? options.node ?? HB_NODE,
        pid,
        pidRole: roleOf(pid, action ?? actionOf(tags)),
        t0,
        t1: Date.now(),
        ...(probe.pushMs === undefined ? {} : { pushMs: probe.pushMs }),
        outcome: writeOutcome(probe.reply, error),
        buildMs: t?.buildMs ?? 0,
        signMs: t?.signMs ?? 0,
        // With no accepted response there is no phase split to report, so the
        // whole wait is charged to the POST — which is where it was spent.
        postMs: t?.postMs ?? (probe.sent ? 0 : performance.now() - started),
        sendMs: t?.sendMs ?? (performance.now() - started),
        readMs: probe.readMs,
        attempts: probe.attempts || undefined,
        bytes: t?.bytes ?? 0,
        ...(probe.refusals ? { refusals: probe.refusals } : {}),
        ok,
        ...(error === undefined ? {} : {
          error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        }),
      });
    };

    try {
      const reply = await sendProbed<T>(tags, options, probe);
      report(true);
      return reply;
    } catch (error) {
      report(false, error);
      throw error;
    }
  }

  return {
    graph: config.graph,
    env,
    activeAddress,
    setTransportTimeouts,
    HB_NODE,
    HB_NODES,
    GAME_PROCESS,
    SHARDS,
    gameProcessFor,
    HUNT_PROCESS,
    HUNT_NODE,
    RANKING_PROCESS,
    RANKING_NODE,
    GAME_OWNER,
    setPidRoles,
    setReadObserver,
    setLiveReads,
    watchProcess,
    setHoldReads,
    setReadSigner,
    readsStaleSince,
    onReadsStale,
    readScheduledSlot,
    readState,
    readStateMap,
    readJSON,
    setScheduleGate,
    setTransportObserver,
    withWritePhase,
    sendMessage,
    setConfirmBackoff,
    pushSlot,
    pendingDeliveries,
    deliverSlot,
    resetReadObservations,
    readSlot,
    setComposedWrites,
    composedWritesEnabled,
    send,
  };
}

export type HyperbeamTransport = ReturnType<typeof createHyperbeamTransport>;
