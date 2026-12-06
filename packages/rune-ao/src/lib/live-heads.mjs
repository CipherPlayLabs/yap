/**
 * One computed-head poller per (node, process) per page, shared by every reader.
 *
 * A process's `now/at-slot` is a few bytes and served from the node's in-memory
 * view. Polling it is how a page learns that a process changed without
 * re-reading the keys it shows: a published key can only differ from the copy
 * already held when the head has moved. So a reader of a LIVE process reads its
 * keys only when the head moves, and asks for them at that head (`?v=<slot>`)
 * so every client on the same head shares one cached response at the node.
 *
 * A process is live while a watcher asks for it (`watch`, at the cadence it
 * names) or while something reads it repeatedly (`touch`, at the background
 * cadence), and stops `idleMs` after the last of both. A hidden page polls nothing and
 * catches up the moment it is shown. Errors back off; a head that is stale or
 * unknown is never trusted (`fresh` answers null and the reader falls back to
 * an ordinary read).
 *
 * A write raises the process's floor to its slot: the head is not trusted
 * below it, and the poller is asked at once, so the change it made is seen on
 * the next head rather than the next tick.
 *
 * Asking first only pays while a process is quiet. One that moved at every one
 * of its last `busyProbes` asks is busy: for the next `blindTicks` ticks its
 * watchers run every tick without asking, and its reads go straight to the
 * node's cache (`fresh` is null), then it is asked again. Either way the one
 * rule holds: a watcher runs whenever the process may have changed.
 */

/**
 * Run `run` whenever any of `pids` moves: single flight (a move during a run
 * runs it once more after), and moves that arrive together run it once.
 * `watch` is the transport's `watchProcess`. Returns the stop.
 *
 * @param {(pid: string, onChange: (slot: number) => void, o?: { node?: string; everyMs?: number }) => () => void} watch
 * @param {Array<string | null | undefined>} pids
 * @param {() => unknown} run
 * @param {{ node?: string; everyMs?: number; debounceMs?: number }} [options]
 */
export function watchAll(watch, pids, run, { node, everyMs, debounceMs = 30 } = {}) {
  let running = false; let again = false; let stopped = false;
  /** @type {any} */ let timer = null;
  const fire = () => {
    if (stopped || timer !== null) return;
    timer = setTimeout(async () => {
      timer = null;
      if (running) { again = true; return; }
      running = true;
      try { await run(); } catch { /* the caller's own errors are its own */ } finally {
        running = false;
        if (again && !stopped) { again = false; fire(); }
      }
    }, debounceMs);
  };
  const unique = [...new Set(pids.filter((pid) => typeof pid === 'string' && pid.length > 0))];
  const stops = unique.map((pid) => watch(/** @type {string} */ (pid), fire,
    { ...(node ? { node } : {}), ...(everyMs ? { everyMs } : {}) }));
  return () => { stopped = true; if (timer !== null) clearTimeout(timer); stops.forEach((stop) => stop()); };
}

/** @param {import('./live-heads.d.mts').LiveHeadsOptions} options */
export function createLiveHeads({
  readHead,
  everyMs = 1000,
  idleMs = 3000,
  maxBackoffMs = 8000,
  graceMs = 500,
  busyProbes = 3,
  blindTicks = 20,
  now = () => Date.now(),
  // Unref'd where it can be: a poller never keeps a Node process alive.
  setTimer = (fn, ms) => { const t = setTimeout(fn, ms); /** @type {any} */ (t)?.unref?.(); return t; },
  clearTimer = (id) => clearTimeout(id),
  doc = typeof document === 'undefined' ? null : document,
} = /** @type {any} */ ({})) {
  /** @type {Map<string, any>} */
  const entries = new Map();
  const id = (node, pid) => `${String(node).replace(/\/$/, '')}|${pid}`;
  const hidden = () => !!doc?.hidden;

  function entry(node, pid) {
    const key = id(node, pid);
    let e = entries.get(key);
    if (!e) {
      e = { key, node, pid, slot: null, seenAt: 0, floor: -1, watchers: new Set(),
        readAt: -Infinity, timer: null, inflight: false, failures: 0, paused: false, moves: [], blind: 0 };
      entries.set(key, e);
    }
    return e;
  }

  // A watched process runs at its fastest watcher's pace, slower than the
  // background one if that is all its watchers ask for; a process only read
  // runs at the background pace.
  const cadence = (e) => (e.watchers.size ? Math.min(...[...e.watchers].map((w) => w.everyMs)) : everyMs);

  function schedule(e, ms) {
    if (e.timer !== null) clearTimer(e.timer);
    e.timer = setTimer(() => { e.timer = null; void poll(e); }, ms);
  }

  function dispose(e) {
    if (e.timer !== null) clearTimer(e.timer);
    e.timer = null;
    entries.delete(e.key);
  }

  async function poll(e) {
    if (entries.get(e.key) !== e || e.inflight) return;
    if (!e.watchers.size && now() - e.readAt > idleMs) { dispose(e); return; }
    if (hidden()) { e.paused = true; return; }
    if (e.blind > 0) {
      e.blind -= 1;
      for (const w of [...e.watchers]) { try { w.onChange(e.slot ?? -1); } catch { /* a watcher never stops the poller */ } }
      schedule(e, cadence(e));
      return;
    }
    e.inflight = true;
    let slot = null;
    try {
      slot = await readHead(e.node, e.pid);
      e.failures = slot === null ? e.failures + 1 : 0;
    } catch {
      e.failures += 1;
    } finally {
      e.inflight = false;
    }
    if (entries.get(e.key) !== e) return;
    if (slot !== null && Number.isSafeInteger(slot) && slot >= 0) {
      const moved = e.slot !== null && slot > e.slot;
      if (e.slot !== null) {
        e.moves = [...e.moves, moved].slice(-busyProbes);
        if (e.moves.length === busyProbes && e.moves.every(Boolean)) { e.blind = blindTicks; e.moves = []; }
      }
      if (e.slot === null || slot >= e.slot) { e.slot = slot; e.seenAt = now(); }
      if (moved) for (const w of [...e.watchers]) { try { w.onChange(slot); } catch { /* a watcher never stops the poller */ } }
    }
    const base = cadence(e);
    // Below its floor the head is asked again soon: a write is landing.
    const next = e.failures ? Math.min(maxBackoffMs, base * 2 ** e.failures)
      : e.slot !== null && e.slot < e.floor ? Math.min(base, 150) : base;
    schedule(e, next);
  }

  function start(e) {
    if (e.timer === null && !e.inflight) schedule(e, 0);
  }

  const onVisibility = () => {
    if (hidden()) return;
    for (const e of entries.values()) if (e.paused) { e.paused = false; start(e); }
  };
  doc?.addEventListener?.('visibilitychange', onVisibility);

  return {
    /** Keep (node, pid) live at `everyMs`; `onChange(slot)` runs each time its head moves. */
    watch(node, pid, onChange, { everyMs: wanted = everyMs } = {}) {
      const e = entry(node, pid);
      const w = { onChange, everyMs: Math.max(100, wanted) };
      e.watchers.add(w);
      // A faster watcher must not wait out a slower tick already scheduled.
      if (e.timer !== null && !e.inflight && w.everyMs < everyMs) schedule(e, 0); else start(e);
      return () => {
        e.watchers.delete(w);
        if (!e.watchers.size) e.readAt = Math.max(e.readAt, now());
      };
    },
    /**
     * A read of (node, pid). Read again within `idleMs`, it is kept live at the
     * background cadence until `idleMs` after the last read; a process read
     * once in a while is never polled for it.
     */
    touch(node, pid) {
      const e = entry(node, pid);
      // Reads in one burst (a refresh reading several keys) are one read.
      const since = now() - e.readAt;
      const again = since >= 200 && since <= idleMs;
      e.readAt = now();
      if (again || e.watchers.size) start(e);
    },
    /** The head, if the poller is live, recent, and at or past the floor; otherwise null. */
    fresh(node, pid) {
      const e = entries.get(id(node, pid));
      if (!e || e.slot === null || e.failures || e.paused || e.blind || hidden()) return null;
      if (e.slot < e.floor) return null;
      return now() - e.seenAt <= cadence(e) + graceMs ? e.slot : null;
    },
    /** A write landed at `slot`: do not trust a head below it, and look now. */
    floor(node, pid, slot) {
      const e = entries.get(id(node, pid));
      if (!e || !Number.isSafeInteger(slot)) return;
      e.floor = Math.max(e.floor, slot);
      if (!e.inflight && !hidden()) schedule(e, 0);
    },
    /** The last head seen, trusted or not. For diagnostics and tests. */
    peek(node, pid) {
      const e = entries.get(id(node, pid));
      return e ? { slot: e.slot, floor: e.floor, failures: e.failures, watchers: e.watchers.size, everyMs: cadence(e), blind: e.blind } : null;
    },
    /** Stop every poller. For tests and teardown. */
    stop() {
      for (const e of [...entries.values()]) dispose(e);
      doc?.removeEventListener?.('visibilitychange', onVisibility);
    },
  };
}
