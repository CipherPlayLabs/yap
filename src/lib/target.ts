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

export function targetFromSearch(search: string, fallback = DEFAULT_NODE) {
  const params = new URLSearchParams(search);
  let node = fallback;
  try { if (params.get('node')) node = normalizeNode(params.get('node')!); } catch { /* use the saved node */ }
  return { node, dao: params.get('dao') || '' };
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
