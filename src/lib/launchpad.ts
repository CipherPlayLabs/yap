/**
 * The Yap launchpad's published state (contracts/yap.lua), read and checked.
 * Pure: the reader is passed in, so node --test drives it with fixtures.
 */
const ID = /^[A-Za-z0-9_-]{43}$/;
export const BUCKETS = 16;

export interface Featured { dao: string; name: string }
export interface YapInfo {
  Standard: string; Configured: boolean; Problem?: string; Daos: number; Next: number;
  Buckets: number; Featured: Featured[]; VanityPrefix: string; Reference: string;
  Gov: { dao: string; wallet: boolean };
}
export interface Listed {
  id: string; n: number; name: string; token: string; ticker: string; denomination: number;
  registrant: string; at: number;
}
export type Reader = (key: string) => Promise<unknown>;

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isText = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.length >= 1 && new TextEncoder().encode(v).length <= max && !/[\u0000-\u001f\u007f]/.test(v);

/** The launchpad buckets a DAO by the sum of its id's bytes, mod 16. */
export function bucketOf(id: string, buckets = BUCKETS): number {
  let sum = 0;
  for (let i = 0; i < id.length; i += 1) sum += id.charCodeAt(i);
  return sum % buckets;
}

/** yapinfo, or null when it is absent or not the launchpad's. */
export function parseInfo(raw: unknown): YapInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const v = raw as Record<string, unknown>;
  if (v.Standard !== 'yap-launchpad/1' || !isInt(v.Daos) || !isInt(v.Next)) return null;
  const featured = Array.isArray(v.Featured)
    ? v.Featured.filter((f): f is Featured => !!f && ID.test((f as Featured).dao) && isText((f as Featured).name, 64))
    : [];
  const gov = (v.Gov && typeof v.Gov === 'object' ? v.Gov : {}) as Record<string, unknown>;
  return {
    Standard: v.Standard, Configured: v.Configured === true,
    Problem: typeof v.Problem === 'string' ? v.Problem : undefined,
    Daos: v.Daos, Next: v.Next, Buckets: isInt(v.Buckets) ? v.Buckets : BUCKETS,
    Featured: featured.map((f) => ({ dao: f.dao, name: f.name })),
    VanityPrefix: typeof v.VanityPrefix === 'string' ? v.VanityPrefix : 'yap',
    Reference: typeof v.Reference === 'string' ? v.Reference : '',
    Gov: { dao: typeof gov.dao === 'string' ? gov.dao : '', wallet: gov.wallet === true },
  };
}

/** One daos-<b> bucket's rows; a row that is malformed or in the wrong bucket is dropped. */
export function parseBucket(raw: unknown, bucket: number): Listed[] {
  if (!Array.isArray(raw)) return [];
  const out: Listed[] = [];
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue;
    const v = r as Record<string, unknown>;
    if (typeof v.id !== 'string' || !ID.test(v.id) || bucketOf(v.id) !== bucket) continue;
    if (!isInt(v.n) || !isText(v.name, 64) || typeof v.token !== 'string' || !ID.test(v.token)) continue;
    out.push({
      id: v.id, n: v.n, name: v.name, token: v.token,
      ticker: typeof v.ticker === 'string' ? v.ticker : '',
      denomination: isInt(v.denomination) && v.denomination <= 18 ? v.denomination : 0,
      registrant: typeof v.registrant === 'string' ? v.registrant : '',
      at: isInt(v.at) ? v.at : 0,
    });
  }
  return out;
}

export interface Directory { info: YapInfo; listed: Listed[] }

/** yapinfo, checked: the launchpad's rules and its featured DAOs. */
export async function readInfo(read: Reader): Promise<YapInfo | null> {
  return parseInfo(await read('yapinfo'));
}

/** Every bucket, newest first. Most of the directory's bytes. */
export async function readListed(read: Reader): Promise<Listed[]> {
  const buckets = await Promise.all(Array.from({ length: BUCKETS }, (_, b) => read(`daos-${b}`)));
  return buckets.flatMap((raw, b) => parseBucket(raw, b)).sort((a, z) => z.n - a.n);
}

/** yapinfo and every bucket; the directory newest first. Null when there is no launchpad. */
export async function readDirectory(read: Reader): Promise<Directory | null> {
  const info = await readInfo(read);
  return info ? { info, listed: await readListed(read) } : null;
}

/** Whether the launchpad lists a DAO: registered (its one bucket) or featured. */
export async function readRegistered(read: Reader, dao: string): Promise<boolean> {
  if (!ID.test(dao)) return false;
  const bucket = bucketOf(dao);
  const [raw, info] = await Promise.all([read(`daos-${bucket}`), readInfo(read)]);
  return parseBucket(raw, bucket).some((r) => r.id === dao) || !!info?.Featured.some((f) => f.dao === dao);
}

/**
 * Whether a DAO matches a directory search: name or ticker contains it, or the
 * id starts with it. Every id starts with the vanity prefix, so an id needs 5+.
 */
export function matchesSearch(query: string, dao: { id: string; name?: string; ticker?: string }): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (q.length >= 5 && dao.id.toLowerCase().startsWith(q)) || !!dao.name?.toLowerCase().includes(q) || !!dao.ticker?.toLowerCase().includes(q);
}

/** The message that lists a DAO: the launchpad reads everything else from its spawn. */
export function registerTags(dao: string) {
  if (!ID.test(dao)) throw new Error('Enter a 43-character DAO process ID.');
  return [{ name: 'Action', value: 'Register' }, { name: 'Dao', value: dao }];
}

/** A unique copy of the module: one `-- nonce:` line, the only difference the
 * launchpad allows, and what keeps two spawns from being byte-identical. */
export function withNonce(code: string, nonce = randomNonce()): string {
  if (!/^[A-Za-z0-9_-]+$/.test(nonce)) throw new Error('A nonce is id characters only.');
  return `${code}\n-- nonce:${nonce}\n`;
}

export function randomNonce(bytes = 12): string {
  const raw = crypto.getRandomValues(new Uint8Array(bytes));
  let s = '';
  for (const b of raw) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Where to get PUSD, which pays the node's gas. */
export const PUSD_URL = 'https://bridge.paralithmarkets.com';
