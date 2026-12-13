/**
 * The node's write admission refusal, and the one rule every write path follows.
 *
 * A HyperBEAM node bounds the writes it holds at once. A write past the bound
 * is answered `503` with `retry-after` and `hb-admission: busy` BEFORE its body
 * is read, verified or stored (PARALITH.md, "Write admission"), so that item
 * was never accepted and re-sending the same signed bytes cannot schedule it
 * twice. Only the header says so: a proxy's 503 says nothing about acceptance,
 * and every other 5xx stays ambiguous -- reconcile, never resend.
 *
 * The refusal is a load signal, not an error: a write that is refused and then
 * accepted is an ordinary write that waited.
 *
 * Its sibling is `402` (gas.mjs): p4 refusing a write the payer cannot cover.
 * Also never accepted, but waiting does not change the answer -- a top-up
 * does -- so `postAdmitted` returns it at once and every write path throws
 * `GasRequiredError` instead of re-sending.
 */
export { GasRequiredError, gasRequiredFrom, isGasRefusal, parseGasRequired } from './gas.mjs';

export const ADMISSION_HEADER = 'hb-admission';

/** Base and cap of the exponential part of the wait, before jitter. */
export const ADMISSION_BACKOFF = Object.freeze({ baseMs: 1_000, capMs: 8_000 });

/** How long a write keeps re-sending a refused item before it gives up. */
export const ADMISSION_BUDGET_MS = 30_000;

function header(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  return headers[name] ?? null;
}

/** `res` (a fetch Response, or `{ status, headers }` with plain headers) is the node's refusal. */
export function isAdmissionRefusal(res) {
  // A 429 is a rate limit (nginx's per-client write limit, or the node's own),
  // answered before the item reaches the scheduler: never accepted either.
  // Five funding streams at 3/s from one client tripped public's 10/s limit.
  if (res?.status === 429) return true;
  return res?.status === 503 && String(header(res.headers, ADMISSION_HEADER) ?? '').trim() === 'busy';
}

/** `retry-after` in ms: delta-seconds or an HTTP date; 1 s when absent or unreadable. */
export function retryAfterMs(value, now = Date.now()) {
  const text = String(value ?? '').trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, at - now) : 1000;
}

/**
 * The wait before re-send number `attempt` (0 for the first): at least what
 * `retry-after` asks, the capped exponential otherwise, plus up to half again
 * of jitter so refused clients do not return in step.
 */
export function admissionDelayMs(attempt, retryAfter, random = Math.random) {
  const exp = Math.min(ADMISSION_BACKOFF.capMs, ADMISSION_BACKOFF.baseMs * 2 ** attempt);
  const wait = Math.max(retryAfter, exp);
  return Math.round(wait + random() * wait / 2);
}

const pause = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(signal.reason); return; }
  const timer = setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
  signal?.addEventListener?.('abort', onAbort, { once: true });
});

/**
 * Run `post` (which sends the SAME signed item each call) until the node does
 * not refuse it, or until a wait would end past `budgetMs`. Returns the last
 * response -- a refusal only when the budget ran out -- and calls `onRefused`
 * once per refusal. An abort during a wait rejects with `AdmissionWaitAborted`:
 * nothing is in flight then, so the abort is definitive.
 */
export async function postAdmitted(post, {
  budgetMs = ADMISSION_BUDGET_MS, signal, onRefused, random = Math.random,
  now = Date.now, sleep = pause,
} = {}) {
  const started = now();
  for (let attempt = 0; ; attempt += 1) {
    const res = await post();
    if (!isAdmissionRefusal(res)) return res;
    try { onRefused?.(); } catch { /* an observer never fails a write */ }
    const wait = admissionDelayMs(attempt, retryAfterMs(header(res.headers, 'retry-after'), now()), random);
    if (now() - started + wait > budgetMs) return res;
    // Release the refused response's connection before waiting.
    try { await res.arrayBuffer?.(); } catch { /* already read, or nothing to read */ }
    try { await sleep(wait, signal); } catch (reason) { throw new AdmissionWaitAborted(reason); }
  }
}

/** Aborted while waiting out a refusal: no request was in flight, so nothing was accepted. */
export class AdmissionWaitAborted extends Error {
  constructor(reason) {
    super('The write was aborted while the node was refusing it; nothing was accepted.');
    this.name = 'AbortError';
    this.cause = reason;
  }
}
