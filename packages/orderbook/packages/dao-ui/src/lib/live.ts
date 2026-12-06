/**
 * A DAO view re-reads when the DAO process moves. The transport keeps one head
 * poller per process per page (`watchProcess`), so the page and its chat share
 * it, and a quiet DAO costs one tiny `at-slot` read per tick.
 */
import { watchAll, watchProcess } from '@runerealm/orderbook-client';

/** How often a shown DAO is asked whether it moved. */
export const DAO_POLL_MS = 2_000;
/** A full re-read regardless, in case the head cannot be read. */
export const DAO_SAFETY_MS = 60_000;

/** Run `run` whenever the DAO moves, and every `DAO_SAFETY_MS` while the page is shown. Returns the stop. */
export function watchDao(node: string, process: string, run: () => unknown): () => void {
  const stop = watchAll(watchProcess, [process], run, { node, everyMs: DAO_POLL_MS });
  const timer = window.setInterval(() => { if (!document.hidden) void run(); }, DAO_SAFETY_MS);
  return () => { stop(); window.clearInterval(timer); };
}
