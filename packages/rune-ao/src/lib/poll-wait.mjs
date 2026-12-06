/**
 * The pause between a pending action's polls, made so a background tab cannot
 * stretch it.
 *
 * Browsers throttle a hidden tab's timers, and Chrome and Brave align them to
 * once a minute after a few minutes in the background. A Play whose reply
 * existed sat on "sending" for 6.5 minutes that way (2026-12-01): four head
 * polls, each behind a 500 ms pause that took a minute. A dedicated worker's
 * timers are not throttled like that, so in a browser the pause is armed there
 * too and ends at whichever timer fires first. It also ends the moment the tab
 * is shown or focused again.
 *
 * Ending early is always safe for the callers: each one polls, and a poll that
 * comes sooner only finds the answer sooner. Outside a browser this is a plain
 * `setTimeout`.
 */

/** The worker, `null` once it has proved unavailable, `undefined` before it is tried. */
let worker;
let nextId = 0;
/** Pauses waiting on the worker, by id. */
const waiting = new Map();

function timerWorker() {
  if (worker !== undefined) return worker;
  worker = null;
  try {
    if (typeof Worker !== 'function' || typeof Blob !== 'function'
      || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return null;
    const source = 'onmessage = (e) => { setTimeout(() => postMessage(e.data.id), e.data.ms); };';
    const created = new Worker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
    created.onmessage = (event) => {
      const done = waiting.get(event.data);
      waiting.delete(event.data);
      done?.();
    };
    // Every pause also has its own `setTimeout`, so a worker that dies only
    // costs the throttling it was there to avoid.
    created.onerror = () => { worker = null; };
    worker = created;
  } catch {
    worker = null;
  }
  return worker;
}

const abortError = () => new DOMException('The request was aborted.', 'AbortError');

/**
 * Resolve after `ms`, sooner if the tab is shown or focused; reject with the
 * signal's reason if `signal` aborts first.
 *
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
export function pollWait(ms, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason ?? abortError());
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    const doc = typeof document !== 'undefined' ? document : null;
    const win = typeof window !== 'undefined' ? window : null;
    let timer;
    const cleanup = () => {
      clearTimeout(timer);
      waiting.delete(id);
      signal?.removeEventListener('abort', onAbort);
      doc?.removeEventListener('visibilitychange', onShown);
      win?.removeEventListener('focus', done);
    };
    function done() { cleanup(); resolve(); }
    function onAbort() { cleanup(); reject(signal.reason ?? abortError()); }
    function onShown() { if (doc.visibilityState === 'visible') done(); }
    timer = setTimeout(done, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (doc && win) {
      doc.addEventListener('visibilitychange', onShown);
      win.addEventListener('focus', done);
      const timers = timerWorker();
      if (timers) {
        waiting.set(id, done);
        timers.postMessage({ id, ms });
      }
    }
  });
}
