/**
 * A write's computed result: its reply, and whether it emitted anything.
 *
 * A process cannot send by itself. A handler that reaches another process puts
 * the message in `results.outbox`. A node that delivers outboxes itself (the
 * process worker's durable per-process delivery queue) sends it whether or not
 * anybody asks, and on such a node `push&slot=N` is a READ that waits for the
 * slot's delivery receipts. On an older node the push is what delivers.
 *
 * Which one the node is decides the rule, so the client asks it (again
 * every few minutes, `nodeDeliversOutboxes`) and never ships ahead of it:
 *
 * - A delivering node: push a slot once when its computed result is KNOWN to
 *   carry outbound messages, and judge it by the receipts in the answer
 *   (`parsePushReceipts`), never by the HTTP status. A slot whose outbox could
 *   not be read is not pushed: the node delivers it anyway.
 * - Any other node: the push is the delivery, so the old rule stands. A slot
 *   whose outbox could not be read costs the keys-only read
 *   (`resultKeysHaveOutbox`) and is pushed when that cannot tell either
 *   (`shouldPushOutbox`), because an undelivered message is a lost action.
 *
 * The reply read already pays for the computation, so it is the read that
 * answers the question. `compute&slot=N/results` asked for as a bundle returns
 * `{ output: { data }, outbox: { ... } }` in one response (measured on hb-test,
 * 2026-10-28: a `Market.Order` slot carried `outbox` with its two settles, a
 * plain write carried `output` alone). No extra read is spent on a write that
 * has nothing to deliver.
 */

/** Headers that make the node inline the result map instead of linking it. */
// `no-cache`: a compute read never hits the node's cache, and without it the node still hashes the
// process's whole published state to build the key (2026-11-30: 134 -> 12 ms of server time a read).
export const SLOT_RESULT_HEADERS = Object.freeze({ accept: 'application/json', 'accept-bundle': 'true', 'cache-control': 'no-cache' });

/** The bundled result of one slot. */
export const slotResultPath = (pid, slot) => `${pid}~process@1.0/compute&slot=${slot}/results`;

const nonEmpty = (value) => value !== null && typeof value === 'object' && Object.keys(value).length > 0;

/**
 * The reply text and the outbox verdict out of a bundled result body.
 * `reply` is null when the body names no inline `output.data` (not computed
 * yet, or a node that did not inline it); the caller treats that as "no reply
 * yet", exactly as an empty `results/output/data` read.
 */
export function parseSlotResult(text) {
  let body;
  try { body = JSON.parse(String(text ?? '')); } catch { return { reply: null, outbox: null }; }
  if (body === null || typeof body !== 'object') return { reply: null, outbox: null };
  const output = body.output ?? body.results?.output;
  const outbox = body.outbox ?? body.results?.outbox;
  const data = output !== null && typeof output === 'object' ? output.data : undefined;
  return {
    reply: typeof data === 'string' && data !== '' ? data : null,
    outbox: nonEmpty(outbox),
  };
}

/**
 * The keys-only form (`compute&slot=N/results` as plain JSON, ~100 bytes):
 * `outbox` is present as a link exactly when the slot emitted something. Asked
 * only of a node that does not deliver outboxes itself, when the reply came
 * from somewhere that does not say. Null when the body is not a result map.
 */
export function resultKeysHaveOutbox(text) {
  let body;
  try { body = JSON.parse(String(text ?? '')); } catch { return null; }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  if (!('output' in body) && !('outbox' in body)) return null;
  const outbox = body.outbox;
  return typeof outbox === 'string' ? outbox !== '' : nonEmpty(outbox);
}

/**
 * The push decision on a node that does NOT deliver outboxes itself. `true`:
 * the result carries messages. `null`: nobody could tell -- push anyway,
 * because there the push is the delivery. `false`: nothing to deliver.
 */
export const shouldPushOutbox = (outbox) => outbox !== false;

/**
 * Where a node says it delivers every slot's outbox itself (durably, signed
 * once, re-posted until assigned) and answers a push with receipts: the node
 * message key `outbox-delivery`, set to `durable`. Any other answer -- a 404,
 * the HTML landing page at 200, another value -- is a node without it.
 */
export const OUTBOX_DELIVERY_PATH = '~meta@1.0/info/outbox-delivery';
export const OUTBOX_DELIVERY_VALUE = 'durable';

const deliveringNodes = new Map();

/**
 * How long an answer about a node is kept. Long enough to cost nothing (one
 * tiny read per node per five minutes), short enough that a node upgraded
 * under a running swarm is followed without restarting it.
 */
export const OUTBOX_DELIVERY_RECHECK_MS = 5 * 60_000;

/**
 * Whether `node` delivers outboxes itself. An answer is kept for `maxAgeMs`
 * (`OUTBOX_DELIVERY_RECHECK_MS`; 0 asks now); a read that got no answer
 * (network, 5xx) is `false` for this call and asked again next time. Unknown
 * means the old rule, never the new one: pushing on a delivering node only
 * waits, while not pushing on an older node loses the message.
 */
export async function nodeDeliversOutboxes(node, {
  fetchImpl = globalThis.fetch, timeoutMs = 3000, maxAgeMs = OUTBOX_DELIVERY_RECHECK_MS,
} = {}) {
  const base = String(node ?? '').replace(/\/+$/, '');
  const known = deliveringNodes.get(base);
  if (known !== undefined && Date.now() - known.at < maxAgeMs) return known.delivers;
  let answer = null;
  try {
    const res = await fetchImpl(`${base}/${OUTBOX_DELIVERY_PATH}`, {
      headers: { accept: 'text/plain' }, signal: AbortSignal.timeout(timeoutMs),
    });
    const text = res.status === 200 ? (await res.text()).trim() : '';
    answer = text === OUTBOX_DELIVERY_VALUE ? true : res.status >= 500 ? null : false;
  } catch { answer = null; }
  if (answer !== null) deliveringNodes.set(base, { delivers: answer, at: Date.now() });
  return answer === true;
}

/** Forget what nodes said (tests, or a host that knows a node was upgraded). */
export function resetNodeDelivery() { deliveringNodes.clear(); }

/** A receipt's assigned slot: a non-negative integer, as a number or its digits. */
const receiptSlot = (r) => r !== null && typeof r === 'object' && r.status !== 'terminal'
  && ((typeof r.slot === 'number' && Number.isSafeInteger(r.slot) && r.slot >= 0)
    || (typeof r.slot === 'string' && /^\d+$/.test(r.slot)));
const receiptTerminal = (r) => r !== null && typeof r === 'object' && r.status === 'terminal';
/**
 * `{target, status: 'pending', reason: 'target_lookup'}`: the node answered while the entry
 * still waited on looking up whether its target is a process at all (a wallet's notice). The
 * node delivers it itself either way; nothing further is owed by this push (RC4e, 2026-11-29).
 */
const receiptLookup = (r) => r !== null && typeof r === 'object' && r.status === 'pending' && r.reason === 'target_lookup';

/**
 * A delivering node's push answer (asked with `SLOT_RESULT_HEADERS`; without
 * `accept-bundle` every value is an `ao:` link and there is nothing to judge):
 * the slot's results plus `slot` and `process`, with the receipt of each
 * outbox entry at the TOP level under that entry's key -- `{id, target,
 * slot}` once its target's scheduler assigned it (`slot` an integer), or
 * `{target, status: 'terminal', reason}` when the node proved it can never be
 * (its target does not exist). A receipt of a target the node holds carries
 * `resulted-in`, the push of the slot it was assigned there, nested the same
 * way; that is the chain's progress, not this slot's verdict. The answer is
 * sent only once every entry has a receipt. Measured on a delivering node,
 * 2026-11-05 (`test/fixtures/push-receipts.json`).
 *
 * `delivered`: every entry has a definitive receipt (a slot, or terminal --
 * nothing is still owed, and repeating the push cannot change a terminal), or
 * is a target lookup the node finishes by itself (`pending`, listed).
 * `terminal` names the entries that will never arrive, for the caller to
 * report. Null when the body is not a result map at all (an error page, an
 * older node's answer): there are no receipts to judge by.
 */
export function parsePushReceipts(text) {
  let body;
  try { body = JSON.parse(String(text ?? '')); } catch { return null; }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const outbox = body.outbox ?? body.results?.outbox;
  if (outbox !== undefined && (outbox === null || typeof outbox !== 'object')) return null;
  const keys = nonEmpty(outbox) ? Object.keys(outbox) : [];
  const receipts = {};
  const terminal = [];
  const pending = [];
  let delivered = true;
  for (const key of keys) {
    const receipt = body[key];
    receipts[key] = receipt ?? null;
    if (receiptTerminal(receipt)) terminal.push(key);
    else if (receiptLookup(receipt)) pending.push(key);
    else if (!receiptSlot(receipt)) delivered = false;
  }
  const output = body.output ?? body.results?.output;
  const data = output !== null && typeof output === 'object' ? output.data : undefined;
  return {
    delivered, receipts, terminal, pending,
    reply: typeof data === 'string' && data !== '' ? data : null,
  };
}

/**
 * A delivering node's refusal to wait on a slot it does not deliver: the
 * process is scheduled elsewhere, so this node keeps no delivery record for
 * it and can never answer with receipts. Its body says so in words.
 */
export const notDeliveringAnswer = (status, text) => status !== 200
  && /does not deliver/i.test(String(text ?? ''));

/**
 * The verdict of one push, the same for every transport. `delivers` is what
 * the client believed when it sent it.
 *
 * - `delivered`: the receipts' verdict on a delivering node; null on any other
 *   node, where the status is all there is.
 * - `notDelivering`: a delivering node said it does not deliver this process.
 *   That is an error to surface (the push went to the wrong node), never a
 *   reason to fall back. A client that believed the node was older asks it
 *   again first: only an upgraded node can answer this way, and only a node
 *   still saying it is older is judged by the old rule.
 */
export async function pushVerdict(node, status, text, delivers, { fetchImpl = globalThis.fetch } = {}) {
  if (notDeliveringAnswer(status, text)
      && (delivers || await nodeDeliversOutboxes(node, { fetchImpl, maxAgeMs: 0 }))) {
    return { delivered: false, notDelivering: true };
  }
  if (!delivers) return { delivered: null, notDelivering: false };
  return {
    delivered: status >= 200 && status < 300 && parsePushReceipts(text)?.delivered === true,
    notDelivering: false,
  };
}
