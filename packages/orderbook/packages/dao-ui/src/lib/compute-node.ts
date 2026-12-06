/**
 * Which node to read a DAO from. A node that does not compute a process still
 * answers for it, with a stub at slot 0, and a node a link names may lie about
 * anything. So only a TRUSTED node is asked which scheduler the DAO has; that
 * scheduler's own signed location record says where the DAO is computed.
 */
import { resolveLocation } from '../../../../../../packages/hypertoken/src/location.mjs';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** A published value as text, or null. An HTML page at 200 is the node's landing page: the key is absent. */
async function field(fetcher: Fetch, url: string): Promise<string | null> {
  try {
    const res = await fetcher(url, { headers: { accept: 'text/plain' } });
    const text = (await res.text()).trim();
    return res.ok && text && !/^<(!doctype|html)/i.test(text) ? text : null;
  } catch { return null; }
}

async function slot(fetcher: Fetch, node: string, process: string): Promise<number> {
  const text = await field(fetcher, `${node}/${process}~process@1.0/now/at-slot`);
  return text && /^\d+$/.test(text) ? Number(text) : -1;
}

/**
 * The node to read from, and whether a trusted node vouches for it.
 *
 * A trusted `node` stands unless it is behind the DAO's home. Any other `node`
 * is never asked about itself: it loses to the home a trusted node points at,
 * and is returned (unvouched) only when no trusted node knows the DAO.
 */
export async function computeNode(node: string, process: string, trusted: string[] = [node],
  fetcher: Fetch = fetch): Promise<{ node: string; vouched: boolean }> {
  const given = trusted.includes(node);
  const asked = given ? [node, ...trusted.filter((t) => t !== node)] : trusted;
  let scheduler: string | null = null;
  for (const t of asked) if ((scheduler = await field(fetcher, `${t}/${process}/scheduler`))) break;
  const home = scheduler ? (await resolveLocation(scheduler, { via: asked, fetch: fetcher as typeof fetch }))?.url : undefined;
  if (!home) return { node, vouched: given };
  if (home === node || !given) return { node: home, vouched: true };
  const [at, current] = await Promise.all([slot(fetcher, node, process), slot(fetcher, home, process)]);
  if (at >= current) return { node, vouched: true };
  console.warn(`DAO ${process}: ${node} is at slot ${at}, its scheduler's node ${home} at ${current}; reading from ${home}.`);
  return { node: home, vouched: true };
}
