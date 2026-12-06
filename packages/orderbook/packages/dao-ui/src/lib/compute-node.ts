/**
 * Which node to read a DAO from. A node that does not compute a process still
 * answers for it, with a stub at slot 0, so a link's `node` is checked against
 * the node that schedules the DAO and loses to it whenever it is behind. That
 * node is where the scheduler's own signed location record says it is.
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
 * `node` when it is the DAO's home node, its scheduler is unknown, or it is at
 * least as current as the home node; otherwise the home node.
 */
export async function computeNode(node: string, process: string, fetcher: Fetch = fetch): Promise<string> {
  const scheduler = await field(fetcher, `${node}/${process}/scheduler`);
  const home = scheduler ? (await resolveLocation(scheduler, { via: [node], fetch: fetcher as typeof fetch }))?.url : undefined;
  if (!home || home === node) return node;
  const [given, current] = await Promise.all([slot(fetcher, node, process), slot(fetcher, home, process)]);
  if (given >= current) return node;
  console.warn(`DAO ${process}: ${node} is at slot ${given}, its scheduler's node ${home} at ${current}; reading from ${home}.`);
  return home;
}
