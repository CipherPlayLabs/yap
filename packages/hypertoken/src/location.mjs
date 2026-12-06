/**
 * Where a node is, as the node itself signed it.
 *
 * Every HyperBEAM node signs a `Scheduler-Location` record (dev_location.erl):
 * an ANS-104 item whose `Url` tag is where its address can be reached. Any
 * node serves any record (`/~location@1.0/<address>`), so the node asked is
 * only a courier: a record counts when its owner hashes to the address and
 * the owner's signature covers the tags. Nothing is believed because a URL
 * answered, and no list of nodes is kept anywhere.
 *
 * A record carries its signing time (`Nonce`, ms) and `Time-To-Live`. An
 * expired one is renewed by asking the node at its own URL: an unsigned GET of
 * `/~location@1.0/node` returns its current record or signs a fresh one.
 */
import { avroTags, ownerAddress, verifyItem } from './ans104.mjs';
import { cleanNode, readPublished } from './read.mjs';
import { isId } from './quantity.mjs';

const tagOf = (tags, name) => tags.find((t) => t.name.toLowerCase() === name)?.value;

/**
 * The verified location in a `/~location@1.0` JSON reply, or null.
 * @returns {Promise<{ address: string, url: string, signedAt: number, expires: number } | null>}
 */
export async function verifyLocation(record, address, { now = Date.now() } = {}) {
  if (!isId(address) || !record || typeof record !== 'object') return null;
  for (const c of Object.values(record.commitments ?? {})) {
    if (c?.['commitment-device'] !== 'ans104@1.0') continue;
    if (typeof c.owner !== 'string' || typeof c.signature !== 'string') continue;
    const tags = Object.keys(c['original-tags'] ?? {}).sort((a, b) => Number(a) - Number(b))
      .map((k) => c['original-tags'][k]);
    if (!tags.every((t) => typeof t?.name === 'string' && typeof t?.value === 'string')) continue;
    try {
      if (await ownerAddress(c.owner) !== address) continue;
      if (!await verifyItem({ type: c.type, owner: c.owner, signature: c.signature, tags: avroTags(tags) })) continue;
    } catch { continue; }
    const url = tagOf(tags, 'url');
    const signedAt = Number(tagOf(tags, 'nonce'));
    const ttl = Number(tagOf(tags, 'time-to-live'));
    if (tagOf(tags, 'type') !== 'Scheduler-Location' || typeof url !== 'string' || !/^https?:\/\//.test(url)) continue;
    if (!Number.isSafeInteger(signedAt) || !Number.isSafeInteger(ttl)) continue;
    const expires = signedAt + ttl;
    if (expires <= now) continue;
    return { address, url: cleanNode(url), signedAt, expires };
  }
  return null;
}

async function getJson(f, url, timeoutMs) {
  try {
    const res = await f(url, { headers: { accept: 'application/json' },
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined });
    if (!res.ok) return null;
    const text = await res.text();
    return text.trimStart().startsWith('{') ? JSON.parse(text) : null;
  } catch { return null; }
}

/** The newest stale record a courier holds, for its URL alone (renewal). */
function staleUrl(record) {
  for (const c of Object.values(record?.commitments ?? {})) {
    const tags = Object.values(c?.['original-tags'] ?? {});
    const url = tags.find((t) => t?.name?.toLowerCase() === 'url')?.value;
    if (typeof url === 'string' && /^https?:\/\//.test(url)) return url;
  }
  return null;
}

/**
 * Resolve one address through any of `via` (courier nodes), in order.
 * @returns {Promise<{ address: string, url: string, signedAt: number, expires: number } | null>}
 */
export async function resolveLocation(address, { via = [], fetch: f = globalThis.fetch, now = Date.now(), timeoutMs = 10_000 } = {}) {
  const couriers = [...new Set(via.map(cleanNode))];
  for (const courier of couriers) {
    const record = await getJson(f, `${courier}/~location@1.0/${address}?variant=ao.N.1`, timeoutMs);
    const found = await verifyLocation(record, address, { now });
    if (found) return found;
    // Expired or unsigned here: the node it names may sign a fresh one. That
    // URL is a hint only; the fresh record is verified the same way.
    const hint = staleUrl(record);
    if (hint) {
      const fresh = await verifyLocation(await getJson(f, `${cleanNode(hint)}/~location@1.0/node`, timeoutMs), address, { now });
      if (fresh) return fresh;
    }
  }
  return null;
}

/**
 * Resolve many addresses. Each node found becomes a courier for the rest, so
 * one starting node is enough. Unresolved addresses map to null.
 * @returns {Promise<Map<string, { address: string, url: string, signedAt: number, expires: number } | null>>}
 */
export async function resolveLocations(addresses, { via = [], fetch, now, timeoutMs } = {}) {
  const out = new Map();
  const couriers = [...via];
  const pending = [...new Set(addresses.filter(isId))];
  const found = await Promise.all(pending.map((a) => resolveLocation(a, { via: couriers, fetch, now, timeoutMs })));
  pending.forEach((a, i) => out.set(a, found[i]));
  // A second pass through the nodes the first one found.
  const more = [...new Set(found.filter(Boolean).map((l) => l.url))].filter((u) => !couriers.map(cleanNode).includes(u));
  const missing = pending.filter((a) => !out.get(a));
  if (more.length && missing.length) {
    const again = await Promise.all(missing.map((a) => resolveLocation(a, { via: more, fetch, now, timeoutMs })));
    missing.forEach((a, i) => out.set(a, again[i]));
  }
  return out;
}

/**
 * Every node a hypertoken root names, at the URL each one signed: the root's
 * attestors and its ledgers' schedulers (its published `bridgeinfo`), plus
 * the starting nodes themselves. `node` is asked first and each of `entry`
 * after it, so one node being down never hides the rest. Entry nodes are
 * places to ask, never trusted for where anything is: every location found
 * is the node's own signed record. A root no entry can read contributes
 * nothing.
 * @returns {Promise<{ ao: string, url: string }[]>}
 */
export async function rootNodes(roots, { node, entry = [], fetch: f = globalThis.fetch, now, timeoutMs } = {}) {
  const starts = [...new Set([node, ...entry].filter(Boolean).map(cleanNode))];
  const owns = await Promise.all(starts.map((s) => f(`${s}/~meta@1.0/info/address`)
    .then((r) => (r.ok ? r.text() : ''), () => '').then((t) => t.trim())));
  const named = await Promise.all(roots.filter(Boolean).map(async (root) => {
    for (const s of starts) {
      const r = await readPublished(s, root, 'bridgeinfo', { fetch: f }).catch(() => null);
      const v = r?.present && r.value && typeof r.value === 'object' ? r.value : null;
      if (v) return [...(Array.isArray(v.attestors) ? v.attestors.map((a) => a?.ao) : []),
        ...Object.values(v.ledgers ?? {}).map((l) => l?.scheduler)];
    }
    return [];
  }));
  const found = await resolveLocations([...owns, ...named.flat()], { via: starts, fetch: f, now, timeoutMs });
  return [...found.values()].flatMap((l) => (l ? [{ ao: l.address, url: l.url }] : []));
}
