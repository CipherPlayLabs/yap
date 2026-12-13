/**
 * The early-access rewards API (link.paralithmarkets.com/rewards), and a mock
 * of it for building against before the service is live.
 *
 * Replies are normalised here so the UI sees one shape: ACTIONS says where
 * each coverage action is done. Joining returns a token, kept per wallet in
 * this browser, which the link and verify calls carry.
 * Points are shown raw; nothing here knows or carries a weight.
 */

export const REWARDS_API = 'https://link.paralithmarkets.com/rewards';
/** Where the leaderboard lives. */
export const REWARDS_PAGE = 'https://paralithmarkets.com/rewards';

export type LinkKind = 'x' | 'discord' | 'email';
export type LinkState = 'none' | 'pending' | 'verified';
/** The groups we know, in the order shown; the service may send more, shown after them. */
export const PRODUCTS: { key: string; label: string; href: string }[] = [
  { key: 'game', label: 'Game', href: 'https://game.paralithmarkets.com' },
  { key: 'trading', label: 'Trading', href: 'https://trade.paralithmarkets.com' },
  { key: 'vaults', label: 'Vaults', href: 'https://trade.paralithmarkets.com/vaults' },
  { key: 'bridge', label: 'Bridge', href: 'https://bridge.paralithmarkets.com' },
];

/** Where each known coverage id is done, by group. An unknown id links to its group's site. */
const GAME = 'https://game.paralithmarkets.com';
const TRADE = 'https://trade.paralithmarkets.com';
const BRIDGE = 'https://bridge.paralithmarkets.com';
export const ACTIONS: Record<string, Record<string, { label: string; href: string }>> = {
  game: {
    joined: { label: 'Join the game', href: `${GAME}/factions` },
    worship: { label: 'Worship', href: `${GAME}/companion` },
    care: { label: 'Feed or play', href: `${GAME}/companion` },
    quest: { label: 'Finish a quest', href: `${GAME}/companion` },
    levelup: { label: 'Level up', href: `${GAME}/companion` },
    learnmove: { label: 'Learn a move', href: `${GAME}/companion` },
    arena: { label: 'Fight in the arena', href: `${GAME}/arena` },
    arenawin: { label: 'Win in the arena', href: `${GAME}/arena` },
    hunt: { label: 'Go on a hunt', href: `${GAME}/hunt` },
    capture: { label: 'Capture a companion', href: `${GAME}/hunt` },
  },
  trading: {
    order: { label: 'Place an order', href: `${TRADE}/orderbook` },
    fill: { label: 'Get an order filled', href: `${TRADE}/orderbook` },
    manage: { label: 'Cancel or amend an order', href: `${TRADE}/orderbook` },
    markets: { label: 'Trade more markets', href: `${TRADE}/orderbook` },
    faucet: { label: 'Claim from the PUSD faucet', href: `${TRADE}/orderbook` },
  },
  vaults: {
    deposit: { label: 'Deposit to a vault', href: `${TRADE}/vaults` },
    lock: { label: 'Lock vault shares', href: `${TRADE}/vaults` },
    withdraw: { label: 'Withdraw from a vault', href: `${TRADE}/vaults` },
  },
  bridge: {
    base: { label: 'Bridge from Base', href: BRIDGE },
    solana: { label: 'Bridge from Solana', href: BRIDGE },
    sui: { label: 'Bridge from Sui', href: BRIDGE },
    redeem: { label: 'Bridge out', href: BRIDGE },
    ledgermove: { label: 'Move PUSD to another ledger', href: BRIDGE },
    root: { label: 'Move PUSD to or from the root', href: BRIDGE },
  },
};

export interface RewardAction { id: string; label: string; href?: string }
export interface Group { key: string; label: string; href?: string; done: RewardAction[]; todo: RewardAction[] }
export interface RewardsMe {
  joined: boolean;
  legacy: boolean;
  linked: Record<LinkKind, LinkState>;
  points: number;
  /** Consecutive days with a counted action, and whether today is one of them. */
  streakDays: number;
  streakToday: boolean;
  /** Whatever groups the service sends: the known ones first, in PRODUCTS order. */
  groups: Group[];
}
export interface LeaderRow {
  rank: number;
  address: string;
  points: number;
  /** 0-100. */
  coverage: number;
  /** How many of X, Discord and email; never which. */
  linkedCount: number;
  legacy: boolean;
}
export interface Nonce { nonce: string; message?: string; turnstileSiteKey?: string }
/** Something to do on X; `href` is where to do it. `weekly` is done for this ISO week only. */
export interface XTask { id: string; label: string; href?: string; points: number; done: boolean }

export interface RewardsConfig { released: boolean; links: Partial<Record<LinkKind, boolean>> }

export interface RewardsApi {
  /** Whether the program is open to everybody yet, and which links work (absent: assume they do). */
  config(): Promise<RewardsConfig>;
  nonce(address: string): Promise<Nonce>;
  join(address: string, item: Uint8Array, turnstileToken: string): Promise<void>;
  me(address: string): Promise<RewardsMe>;
  /** Rescan now and return the fresh record (needs the join token; falls back to `me`). */
  refresh(address: string): Promise<RewardsMe>;
  /** The url to send the browser to; it comes back to `returnTo`. */
  linkStart(kind: 'x' | 'discord', address: string, returnTo: string): Promise<string>;
  linkEmail(address: string, email: string): Promise<LinkState>;
  leaderboard(limit: number): Promise<LeaderRow[]>;
  xTasks(address: string): Promise<XTask[]>;
  /** Check every X task at once (needs the token); the tasks as they stand after. */
  checkX(address: string): Promise<XTask[]>;
}

// -- normalising ------------------------------------------------------------------

const num = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v
  : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : d);
const state = (v: unknown): LinkState => (v === 'pending' || v === 'verified' ? v
  : v === true || v === 'linked' ? 'verified' : 'none');
const https = (v: unknown) => (typeof v === 'string' && /^https:\/\//.test(v) ? v : undefined);
const action = (group: string, fallback?: string) => (v: unknown): RewardAction | null => {
  const o = (typeof v === 'string' ? { id: v } : v && typeof v === 'object' ? v : null) as Record<string, unknown> | null;
  const id = o ? String(o.id ?? o.label ?? '') : '';
  if (!o || !id) return null;
  const known = ACTIONS[group]?.[id];
  return { id, label: String(o.label ?? known?.label ?? id), href: https(o.href) ?? known?.href ?? fallback };
};
const actions = (group: string, v: unknown, fallback?: string) =>
  (Array.isArray(v) ? v.map(action(group, fallback)).filter((a): a is RewardAction => Boolean(a)) : []);
const title = (key: string) => key.charAt(0).toUpperCase() + key.slice(1).replace(/[-_]+/g, ' ');

export function normaliseMe(raw: unknown): RewardsMe {
  const r = (raw ?? {}) as Record<string, any>;
  const linked = r.linked ?? {};
  const cov: Record<string, any> = r.coverage && typeof r.coverage === 'object' ? r.coverage : {};
  const keys = [...PRODUCTS.map((p) => p.key).filter((k) => k in cov), ...Object.keys(cov).filter((k) => !PRODUCTS.some((p) => p.key === k))];
  const groups = keys.map((key): Group => {
    const known = PRODUCTS.find((p) => p.key === key);
    return { key, label: known?.label ?? title(key), href: known?.href,
      done: actions(key, cov[key]?.done, known?.href), todo: actions(key, cov[key]?.todo, known?.href) };
  });
  return {
    joined: r.joined === true,
    legacy: r.legacy === true,
    linked: { x: state(linked.x), discord: state(linked.discord), email: state(linked.email) },
    points: Math.floor(num(r.points)),
    streakDays: Math.max(0, Math.floor(num(r.streakDays))),
    streakToday: r.streakToday === true,
    groups,
  };
}

export function normaliseRows(raw: unknown): LeaderRow[] {
  const list = Array.isArray(raw) ? raw : Array.isArray((raw as any)?.rows) ? (raw as any).rows : [];
  return list.filter((r: any) => r && typeof r.address === 'string').map((r: any, i: number) => ({
    rank: Math.floor(num(r.rank, i + 1)),
    address: r.address,
    points: Math.floor(num(r.points)),
    coverage: Math.max(0, Math.min(100, Math.round(num(r.coverage)))),
    linkedCount: Math.max(0, Math.min(3, Math.floor(num(r.linkedCount)))),
    legacy: r.legacy === true,
  }));
}

export function normaliseTasks(raw: unknown): XTask[] {
  const list = Array.isArray(raw) ? raw : Array.isArray((raw as any)?.tasks) ? (raw as any).tasks : [];
  return list.filter((t: any) => t && (typeof t.id === 'string' || typeof t.id === 'number')).map((t: any) => ({
    id: String(t.id),
    label: String(t.label ?? t.id),
    href: https(t.href),
    points: Math.floor(num(t.points)),
    done: t.done === true,
  }));
}

/** The raw item bytes as base64url, the way the service reads them. */
export function base64url(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// -- who sees it --------------------------------------------------------------------

/**
 * Until release only an opted-in browser sees rewards: `?rewards=preview` on
 * any page opts this site's storage in, `?rewards=off` out, and the param is
 * dropped from the address bar. localStorage is per site, so it is per host.
 */
export const PREVIEW_KEY = 'paralith_rewards_preview';
let previewParamRead = false;
export function previewOn(): boolean {
  if (typeof window === 'undefined') return false;
  if (!previewParamRead) {
    previewParamRead = true;
    const url = new URL(window.location.href);
    const v = url.searchParams.get('rewards');
    if (v === 'preview' || v === 'off') {
      try {
        if (v === 'preview') localStorage.setItem(PREVIEW_KEY, '1'); else localStorage.removeItem(PREVIEW_KEY);
      } catch { /* private window */ }
      url.searchParams.delete('rewards');
      window.history.replaceState(window.history.state, '', url.toString());
    }
  }
  try { return localStorage.getItem(PREVIEW_KEY) === '1'; } catch { return false; }
}
/** A link to a sibling site that keeps an opted-in browser opted in there too. */
export function carryPreview(href: string): string {
  if (!previewOn()) return href;
  try {
    const url = new URL(href);
    url.searchParams.set('rewards', 'preview');
    return url.toString();
  } catch { return href; }
}
const configBy = new WeakMap<RewardsApi, Promise<RewardsConfig>>();
/** Asked once per page; any failure is "not released", with every link assumed to work. */
export function configOf(api: RewardsApi): Promise<RewardsConfig> {
  let p = configBy.get(api);
  if (!p) {
    p = api.config().catch(() => ({ released: false, links: {} }));
    configBy.set(api, p);
  }
  return p;
}
export const released = (api: RewardsApi) => configOf(api).then((c) => c.released === true);

// -- the service -------------------------------------------------------------------

/** No token for this wallet in this browser, or it lapsed: joining again signs in again. */
export class SigninNeeded extends Error {
  constructor() { super('Sign in again.'); }
}
/** The service answered with an error; `status` says which kind. */
export class RewardsError extends Error {
  readonly status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}

/*
  The join token, per wallet. It lives in a cookie on the parent domain so one
  signature serves the game, trade, bridge and the apex alike (localStorage is
  per origin, so joining on the game used to mean signing again on trade).
  localStorage is the fallback where cookies are blocked, and a token found
  only there is moved into the cookie when it is read. It is sent as a Bearer
  header, never as a cookie the service reads.
*/
const TOKEN_MS = 90 * 24 * 3600 * 1000;
const tokenKey = (address: string) => `paralith:rewards-token:${address}`;
const tokenCookie = (address: string) => `paralith_rw_${address.replace(/[^A-Za-z0-9_-]/g, '')}`;
const SHARED_DOMAIN = 'paralithmarkets.com';
function cookieScope(): string {
  if (typeof location === 'undefined') return '';
  const host = location.hostname.toLowerCase();
  const domain = host === SHARED_DOMAIN || host.endsWith(`.${SHARED_DOMAIN}`) ? `; Domain=.${SHARED_DOMAIN}` : '';
  return `${domain}; Path=/; SameSite=Lax${location.protocol === 'https:' ? '; Secure' : ''}`;
}
function writeCookie(address: string, token: string, ms: number) {
  if (typeof document === 'undefined') return;
  try {
    document.cookie = `${tokenCookie(address)}=${ms > 0 ? encodeURIComponent(token) : ''}; Max-Age=${Math.max(0, Math.floor(ms / 1000))}${cookieScope()}`;
  } catch { /* cookies blocked */ }
}
function cookieToken(address: string): string | null {
  if (typeof document === 'undefined') return null;
  try {
    const name = `${tokenCookie(address)}=`;
    const part = document.cookie.split(/;\s*/).find((c) => c.startsWith(name));
    const value = part ? decodeURIComponent(part.slice(name.length)) : '';
    return value || null;
  } catch { return null; }
}
/** This browser's token for the wallet: the shared cookie, else (and then moved into it) localStorage. */
export function readToken(address: string): string | null {
  const shared = cookieToken(address);
  if (shared) return shared;
  try {
    const t = JSON.parse(localStorage.getItem(tokenKey(address)) ?? 'null');
    if (!t || typeof t.token !== 'string' || !(t.until > Date.now())) return null;
    writeCookie(address, t.token, t.until - Date.now());
    return t.token;
  } catch { return null; }
}
function keepToken(address: string, token: unknown) {
  if (typeof token !== 'string' || !token) return;
  writeCookie(address, token, TOKEN_MS);
  try { localStorage.setItem(tokenKey(address), JSON.stringify({ token, until: Date.now() + TOKEN_MS })); } catch { /* private window */ }
}
/** Signed out: this wallet's token goes from every site. */
export function forgetToken(address: string) {
  writeCookie(address, '', 0);
  try { localStorage.removeItem(tokenKey(address)); } catch { /* private window */ }
}
function needToken(address: string): string {
  const token = readToken(address);
  if (!token) throw new SigninNeeded();
  return token;
}

async function call(url: string, init?: RequestInit & { token?: string }) {
  const { token, ...rest } = init ?? {};
  const r = await fetch(url, { ...rest, headers: {
    accept: 'application/json',
    ...(rest.body ? { 'content-type': 'application/json' } : {}),
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  } });
  // A lapsed token stays until joining again replaces it.
  if (r.status === 401) throw new SigninNeeded();
  const text = await r.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* an HTML page is no answer */ }
  if (!r.ok || body === null) throw new RewardsError(body?.error ?? (r.ok ? 'Rewards unavailable.' : `Rewards unavailable (${r.status}).`), r.ok ? 502 : r.status);
  return body;
}

export function httpApi(base = REWARDS_API): RewardsApi {
  const q = (path: string, params: Record<string, string | number>) =>
    `${base}${path}?${new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))}`;
  const me = async (address: string) => normaliseMe(await call(q('/me', { address })));
  return {
    async config() {
      const b = await call(`${base}/config`);
      const links: Partial<Record<LinkKind, boolean>> = {};
      for (const kind of ['x', 'discord', 'email'] as LinkKind[]) if (typeof b.links?.[kind] === 'boolean') links[kind] = b.links[kind];
      return { released: b.released === true, links };
    },
    async nonce(address) {
      const b = await call(q('/nonce', { address }));
      if (typeof b.nonce !== 'string' || !b.nonce) throw new Error('Rewards unavailable.');
      return { nonce: b.nonce, message: typeof b.message === 'string' ? b.message : undefined,
        turnstileSiteKey: typeof b.turnstileSiteKey === 'string' ? b.turnstileSiteKey : undefined };
    },
    async join(address, item, turnstileToken) {
      const b = await call(`${base}/join`, { method: 'POST', body: JSON.stringify({ address, item: base64url(item), turnstileToken }) });
      keepToken(address, b.token);
    },
    me,
    async refresh(address) {
      const token = readToken(address);
      if (token) {
        try {
          return normaliseMe(await call(`${base}/refresh`, { method: 'POST', token, body: JSON.stringify({ address }) }));
        } catch (e) {
          if (!(e instanceof SigninNeeded)) throw e;
        }
      }
      return me(address);
    },
    // The session goes in a header, never a URL; the reply sets the state cookie (hence credentials) and names the authorize page.
    async linkStart(kind, address, returnTo) {
      const b = await call(`${base}/link/${kind}/start`, { method: 'POST', token: needToken(address), credentials: 'include',
        body: JSON.stringify({ address, return: returnTo }) });
      if (typeof b?.url !== 'string') throw new RewardsError('Rewards unavailable.', 502);
      return b.url;
    },
    async linkEmail(address, email) {
      const b = await call(`${base}/link/email`, { method: 'POST', token: needToken(address), body: JSON.stringify({ address, email }) });
      return state(b?.status ?? 'pending') === 'none' ? 'pending' : state(b?.status ?? 'pending');
    },
    async leaderboard(limit) { return normaliseRows(await call(q('/leaderboard', { limit }))); },
    async xTasks(address) { return normaliseTasks(await call(q('/x/tasks', { address }))); },
    async checkX(address) {
      return normaliseTasks(await call(`${base}/x/check`, { method: 'POST', token: needToken(address), body: JSON.stringify({ address }) }));
    },
  };
}

// -- the mock ------------------------------------------------------------------------

const MOCK_KEY = 'paralith:rewards-mock';
const MOCK_TASKS = [
  { id: 'mention', label: 'Mention @paralith_market', href: 'https://x.com/intent/post', points: 20 },
  { id: 'repost', label: 'Repost or quote a Paralith post', href: 'https://x.com/paralith_market', points: 20 },
  { id: 'reply', label: 'Reply to a Paralith post', href: 'https://x.com/paralith_market', points: 20 },
  { id: 'link', label: 'Share a Paralith link', href: 'https://x.com/intent/post', points: 20 },
  { id: 'weekly', label: 'Share this week', href: 'https://x.com/intent/post', points: 30 },
];
const wait = (ms = 350) => new Promise((r) => setTimeout(r, ms));

/** Remembers joins and links in this browser so a reload keeps them. */
export function mockApi(): RewardsApi {
  const load = (): Record<string, { linked: Record<LinkKind, LinkState>; tasks?: string[] }> => {
    try { return JSON.parse(localStorage.getItem(MOCK_KEY) ?? '{}') ?? {}; } catch { return {}; }
  };
  const save = (s: ReturnType<typeof load>) => { try { localStorage.setItem(MOCK_KEY, JSON.stringify(s)); } catch { /* private */ } };
  /** What the service sends: coverage as ids, the same normalising on the way in. */
  const meFor = (address: string): RewardsMe => {
    const rec = load()[address];
    const seed = [...address].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
    const coverage = Object.fromEntries(PRODUCTS.map(({ key }, p) => {
      const ids = Object.keys(ACTIONS[key]);
      const done = rec ? (seed >> (p * 2)) % (ids.length + 1) : 0;
      return [key, { done: ids.slice(0, done), todo: ids.slice(done) }];
    }));
    const linked = rec?.linked ?? { x: 'none', discord: 'none', email: 'none' };
    const points = rec ? 100 + (seed % 900) + Object.values(linked).filter((s) => s === 'verified').length * 50 : 0;
    return normaliseMe({ joined: Boolean(rec), legacy: rec ? seed % 3 === 0 : false, linked, points,
      streakDays: rec ? seed % 9 : 0, streakToday: rec ? seed % 2 === 0 : false, coverage });
  };
  const edit = (address: string, f: (linked: Record<LinkKind, LinkState>) => void) => {
    const s = load();
    if (!s[address]) throw new Error('Join first.');
    f(s[address].linked);
    save(s);
  };
  return {
    async config() { return { released: false, links: { email: false } }; },
    async nonce() { await wait(); return { nonce: Math.random().toString(36).slice(2) }; },
    async join(address) {
      await wait(600);
      const s = load();
      s[address] ??= { linked: { x: 'none', discord: 'none', email: 'none' } };
      save(s);
    },
    async me(address) { await wait(); return meFor(address); },
    async refresh(address) { await wait(); return meFor(address); },
    async linkStart(kind, address, returnTo) {
      edit(address, (l) => { l[kind] = 'verified'; });
      const url = new URL(returnTo);
      url.searchParams.set('rewards_linked', kind);
      return url.toString();
    },
    async linkEmail(address) {
      await wait();
      edit(address, (l) => { l.email = 'pending'; });
      setTimeout(() => edit(address, (l) => { l.email = 'verified'; }), 8000);
      return 'pending';
    },
    async leaderboard(limit) {
      await wait();
      const mine = Object.keys(load()).map((address) => ({ address, ...meFor(address) }));
      const shorten = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
      const fake = Array.from({ length: 30 }, (_, i) => ({
        address: Array.from({ length: 43 }, (_, j) => 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_'[(i * 7919 + j * 104729) % 64]).join(''),
        points: 2400 - i * 70, legacy: i % 4 === 0, linkedCount: i % 4, coverage: 100 - i * 3,
      }));
      const rows = [
        ...fake,
        ...mine.map((m) => {
          const all = m.groups.flatMap((g) => [...g.done, ...g.todo]).length;
          const done = m.groups.flatMap((g) => g.done).length;
          return { address: m.address, points: m.points, legacy: m.legacy, coverage: all ? (100 * done) / all : 0,
            linkedCount: Object.values(m.linked).filter((s) => s === 'verified').length };
        }),
      ].sort((a, b) => b.points - a.points).slice(0, limit).map((r, i) => ({ ...r, rank: i + 1, address: shorten(r.address) }));
      return normaliseRows(rows);
    },
    async xTasks(address) {
      await wait();
      const done = load()[address]?.tasks ?? [];
      return MOCK_TASKS.map((t) => ({ ...t, done: done.includes(t.id) }));
    },
    async checkX(address) {
      await wait(800);
      const s = load();
      if (s[address]?.linked.x !== 'verified') throw new Error('Link your X account first.');
      s[address].tasks = MOCK_TASKS.filter((_, i) => i % 2 === 0).map((t) => t.id);
      save(s);
      return MOCK_TASKS.map((t) => ({ ...t, done: s[address].tasks!.includes(t.id) }));
    },
  };
}
