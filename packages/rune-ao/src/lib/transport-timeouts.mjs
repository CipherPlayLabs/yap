/** Default interactive budgets; each transport instance owns its override. */
export const DEFAULT_TRANSPORT_TIMEOUTS = Object.freeze({
  publishedReadMs: 3000,
  computeReadMs: 6000,
  replyMs: 25000,
  replyRecoveryMs: 30000,
  deliveryMs: 90000,
});

/**
 * The longest a push socket may stay open: the client's own wait, not a
 * delivery deadline (a node that delivers outboxes itself does so whether or
 * not anybody is reading). undici's own `headersTimeout` and `bodyTimeout`
 * (300 s) aborted pushes at five minutes, silently, under this ten-minute
 * cap, so a Node host gives PUSHES, and only pushes, a dispatcher with its
 * clocks raised to this (keepalive.mjs, `pushRequestInit`). Every other
 * request keeps undici's defaults under its own AbortSignal.
 */
export const PUSH_SOCKET_CAP_MS = 10 * 60_000;

// On `globalThis` under a registered symbol, not in a module variable: the
// swarm's bundled client carries its own copy of this module, and the
// dispatcher keepalive.mjs installs must reach it too. Per thread, like the
// global dispatcher itself.
const PUSH_DISPATCHER = Symbol.for('paralith.push-dispatcher');

/** Install the dispatcher pushes use (a Node host; never set in a browser). */
export function setPushDispatcher(dispatcher) { globalThis[PUSH_DISPATCHER] = dispatcher ?? undefined; }

/** `fetch` init for a push: the long-clock dispatcher when a host installed one. */
export function pushRequestInit() {
  const dispatcher = globalThis[PUSH_DISPATCHER];
  return dispatcher ? { dispatcher } : {};
}

export function resolveTransportTimeouts(overrides = {}) {
  for (const [key, value] of Object.entries(overrides)) {
    if (!Object.hasOwn(DEFAULT_TRANSPORT_TIMEOUTS, key)) throw new Error(`unknown transport timeout '${key}'`);
    if (!Number.isSafeInteger(value) || value < 1 || value > 2147483647) {
      throw new Error(`${key} must be a positive integer number of milliseconds within the timer limit`);
    }
  }
  return Object.freeze({ ...DEFAULT_TRANSPORT_TIMEOUTS, ...overrides });
}
