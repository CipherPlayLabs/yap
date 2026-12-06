export const DEFAULT_NODE = 'https://hyperbeam.tylerw.ai';
export const NODE_KEY = 'yap-node';
const ID = /^[A-Za-z0-9_-]{43}$/;

export function normalizeNode(value: string) {
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw new Error('Enter a valid HTTP or HTTPS node URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Enter an HTTP or HTTPS node URL without credentials, a query, or a fragment.');
  }
  return url.href.replace(/\/+$/, '');
}

export function savedNode(fallback = DEFAULT_NODE) {
  try { return normalizeNode(localStorage.getItem(NODE_KEY) || fallback); }
  catch { return DEFAULT_NODE; }
}

/** Nodes as a trust list: normalized, in order, each once; anything invalid is left out. */
export function trustedNodes(...nodes: Array<string | null | undefined>) {
  const out: string[] = [];
  for (const value of nodes) {
    try { const node = normalizeNode(value ?? ''); if (!out.includes(node)) out.push(node); } catch { /* not a node */ }
  }
  return out;
}

/**
 * The DAO and node a URL asks for. A link's node is taken only with a DAO and
 * only when `allowed`; any other is returned as `ask`, and the page opens
 * nothing until the user answers.
 */
export function targetFromSearch(search: string, fallback: string, allowed: (node: string) => boolean) {
  const params = new URLSearchParams(search);
  const dao = params.get('dao') || '';
  let linked = '';
  try { if (params.get('node')) linked = normalizeNode(params.get('node')!); } catch { /* use the saved node */ }
  if (!ID.test(dao) || !linked || linked === fallback) return { node: fallback, dao, ask: '' };
  return allowed(linked) ? { node: linked, dao, ask: '' } : { node: fallback, dao, ask: linked };
}

/** A node URL for a label: everything but `https://`, so plain HTTP still shows. */
export function hostOf(node: string) {
  return node.replace(/^https:\/\//, '');
}

export function parseDaoTarget(value: string, node: string) {
  const input = value.trim();
  if (ID.test(input)) return { node: normalizeNode(node), dao: input };
  let url: URL;
  try { url = new URL(input); } catch { throw new Error('Enter a DAO link or a 43-character DAO process ID.'); }
  const dao = url.searchParams.get('dao') || '';
  if (!['http:', 'https:'].includes(url.protocol) || !ID.test(dao)) {
    throw new Error('Enter a DAO link or a 43-character DAO process ID.');
  }
  return { node: normalizeNode(url.searchParams.get('node') || node), dao };
}
