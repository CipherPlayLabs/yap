/** Find a past execution by its scheduler timestamp. GET-only, never signs or pushes. */
export async function readExecutionAt({ node, process, timestamp, fetchImpl = fetch, signal }) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(process) || !Number.isSafeInteger(timestamp) || timestamp <= 0) return null;
  const root = node.replace(/\/+$/, '');
  const read = async (path, jsonHeaders = false) => {
    const response = await fetchImpl(`${root}/${path}`, {
      // A compute read never hits the node's cache: `no-cache` spares it hashing the whole state for the key.
      headers: { ...(jsonHeaders ? { accept: 'application/json' } : {}), ...(path.includes('/compute&slot=') ? { 'cache-control': 'no-cache' } : {}) },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`Execution read failed (${response.status}).`);
    const text = (await response.text()).trim();
    if (!text || text.startsWith('<')) throw new Error('Execution data is unavailable.');
    return JSON.parse(text);
  };
  const link = async id => {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(id)) throw new Error('Invalid scheduler link.');
    return read(id, true);
  };
  // A field arrives inline, as an "ao:<id>" value (v0.11), or as a `<key>+link` sibling.
  const field = (object, key) => {
    const value = object?.[key];
    if (typeof value === 'string' && value.startsWith('ao:')) return link(value.slice(3));
    if (value !== undefined) return value;
    const linked = object?.[`${key}+link`];
    return linked === undefined ? undefined : link(linked);
  };
  // Only search slots already computed. Asking for a future slot is unsafe.
  const head = Number(await read(`${process}~process@1.0/now/at-slot`));
  if (!Number.isSafeInteger(head) || head < 0) return null;
  let lo = 0, hi = head;
  while (lo <= hi) {
    const slot = Math.floor((lo + hi) / 2);
    const page = await read(`${process}~process@1.0/schedule?from=${slot}&to=${slot}`, true);
    const index = await field(page, 'assignments');
    const assignment = await field(index, String(slot));
    if (!assignment || typeof assignment !== 'object') throw new Error('Invalid scheduler link.');
    const at = Number(assignment.timestamp);
    if (!Number.isSafeInteger(at)) throw new Error('The assignment has no timestamp.');
    if (at === timestamp) {
      const reply = await read(`${process}~process@1.0/compute&slot=${slot}/results/output/data`);
      const message = (await field(assignment, 'body')) ?? null;
      return { slot, timestamp: at, reply, message };
    }
    if (at < timestamp) lo = slot + 1; else hi = slot - 1;
  }
  return null;
}
