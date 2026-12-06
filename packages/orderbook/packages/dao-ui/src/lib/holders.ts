import { createAoClient } from '@runerealm/ao/client';
import { readTokenAtoms } from '@runerealm/orderbook-client';

/**
 * Every holder of a token, in whichever layout it publishes: the lua-patch
 * tokens (Rune, RNG, WIN, every Rugless launch) fold holders into
 * `balances-<n>` buckets; an upstream lua@5.3a token (YAP, a stranger's)
 * keeps one `balances` map. One read of the whole published state; buckets
 * win when present, since a folded token's `balances` is only its checkpoint.
 * Null when the state cannot be read; {} when it lists no holders.
 */
export async function readHolders(node: string, token: string): Promise<Record<string, string> | null> {
  const res = await fetch(`${node.replace(/\/+$/, '')}/${token}~process@1.0/now`, { headers: { accept: 'application/json' } });
  if (!res.ok) return null;
  const state = await res.json() as Record<string, unknown>;
  const asObject = (value: unknown): Record<string, string> | null => {
    try {
      const parsed = typeof value === 'string' ? JSON.parse(value) : value;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, string> : null;
    } catch { return null; }
  };
  const buckets = Object.keys(state).filter((key) => /^balances-\d+$/.test(key));
  if (buckets.length === 0) return asObject(state.balances) ?? {};
  return Object.assign({}, ...buckets.map((key) => asObject(state[key]) ?? {}));
}

/** How long a read balance stands for a chat badge: holding changes rarely, and a room has up to fifty authors. */
const HELD_MAX_AGE_MS = 600_000;
const held = new Map<string, { atoms: string | null; at: number }>();

/**
 * Only `addresses`' balances of `token`: the bucket each one falls in
 * (`readTokenAtoms`), never the token's whole state. Reads of one bucket by
 * several authors share a request, and a balance is reused for ten minutes.
 * An address whose balance cannot be read is left out.
 */
export async function readHoldings(node: string, token: string, addresses: string[]): Promise<Record<string, string>> {
  const client = createAoClient({ node, process: token });
  const now = Date.now();
  const entries = await Promise.all([...new Set(addresses)].map(async (address) => {
    const id = `${node}|${token}|${address}`;
    const cached = held.get(id);
    if (cached && now - cached.at < HELD_MAX_AGE_MS) return [address, cached.atoms] as const;
    const atoms = await readTokenAtoms(client, address).catch(() => null);
    held.set(id, { atoms, at: Date.now() });
    return [address, atoms] as const;
  }));
  return Object.fromEntries(entries.filter((entry): entry is readonly [string, string] => entry[1] !== null));
}
