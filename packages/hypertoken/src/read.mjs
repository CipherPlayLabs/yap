/**
 * Published-state reads. Never a slot, never a dry run: every value comes from
 * `/<pid>~process@1.0/now/<key>` with `accept: application/json`.
 *
 * An absent key is answered by the node's own HTML landing page AT STATUS 200
 * (CLAUDE.md, "Some names are the platform's"), so HTML at 200 means "absent",
 * never "parse error" and never data.
 */

const HTML = /^\s*<(!doctype|html|head|body)/i;

/**
 * The published key holding `address`'s RootSequence on a PUSD root: pusd.lua
 * folds `rootintents` into 32 `rootintents-<n>` keys, n = the sum of the
 * address's first four bytes mod 32. Each is `{[account]: {sequence, epoch}}`.
 */
export function rootIntentKey(address) {
  const s = String(address ?? '');
  let sum = 0;
  for (let i = 0; i < 4 && i < s.length; i += 1) sum += s.charCodeAt(i);
  return `rootintents-${sum % 32}`;
}

/** The node URL without a trailing slash; `https://` added when missing. */
export const cleanNode = (url) => String(url ?? '').trim().replace(/\/+$/, '').replace(/^(?!https?:\/\/)/, 'https://');

/**
 * Unwrap the node's JSON envelopes: `{ao-result: 'body', body}` and values that
 * were published as an encoded JSON string. At most three layers.
 */
export function unwrap(value) {
  for (let depth = 0; depth < 3; depth += 1) {
    if (value && typeof value === 'object' && !Array.isArray(value) && value['ao-result'] === 'body') value = value.body;
    else if (typeof value === 'string' && /^\s*[[{]/.test(value)) {
      try { value = JSON.parse(value); } catch { break; }
    } else break;
  }
  return value;
}

/**
 * Read one published key.
 * @returns {Promise<{ present: boolean, value?: unknown, text?: string, status?: number, error?: string }>}
 *   `present: false` for a 404, an HTML body (at any status), or an empty body.
 *   Network and 5xx failures come back as `error` so callers can tell
 *   "absent" (a fact) from "unreadable" (no fact).
 */
export async function readPublished(node, pid, key, { fetch: f = globalThis.fetch, timeoutMs = 20_000 } = {}) {
  const url = `${cleanNode(node)}/${pid}~process@1.0/now/${key}`;
  let res;
  try {
    res = await f(url, {
      headers: { accept: 'application/json', 'cache-control': 'no-cache' },
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined,
    });
  } catch (error) {
    return { present: false, error: `unreachable: ${error?.message ?? error}` };
  }
  const text = await res.text();
  if (HTML.test(text)) return { present: false, status: res.status, text };
  if (res.status === 404) return { present: false, status: 404, text };
  if (!res.ok) return { present: false, status: res.status, error: `HTTP ${res.status}`, text };
  if (text.trim() === '') return { present: false, status: res.status, text };
  try {
    return { present: true, status: res.status, text, value: unwrap(JSON.parse(text)) };
  } catch {
    // A bare scalar published with accept: application/json can still arrive raw.
    return { present: true, status: res.status, text, value: text.trim().replace(/^"+|"+$/g, '') };
  }
}

/** Stable JSON: object keys sorted, recursively. Used for convergence and signing. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  if (typeof value === 'bigint') return JSON.stringify(value.toString());
  return JSON.stringify(value ?? null);
}
