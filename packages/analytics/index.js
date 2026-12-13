// Product analytics for every Paralith site: our self-hosted OpenPanel, one helper.
//
// OpenPanel's script and API are same-origin, `/_analytics/op1.js` and
// `/_analytics/track`, which each site's nginx proxies to the private instance
// (.cipherplay/analytics.nginx.conf), so no public page names that host. A site
// built without a client id makes no request at all. Cookieless: OpenPanel
// identifies a device by a server-side daily-salted hash, and this helper writes
// nothing to cookies or storage, so no consent banner. The one exception is the
// team's own opt-in: `?internal=1` stores INTERNAL_KEY and marks every event
// from that browser `internal`; `?internal=0` clears it. Events: docs/ANALYTICS.md.

const ATTRIBUTION = /^(utm_[a-z]+|ref|gclid|fbclid|twclid)$/i;
// Query params that carry a credential (Discord link codes, OAuth replies). Every
// other param is a route (`?token=<id>`, `?dao=`) and is kept.
const SECRET_PARAM = /^(code|state|access_token|id_token|refresh_token|key|secret|sig|signature|password|seed|mnemonic|jwk)$/i;
const SECRET_KEY = /seed|mnemonic|private|secret|password|jwk|token|signature|code/i;
const SAME_ORIGIN = '/_analytics';
const INTERNAL_KEY = 'paralith_internal';
// The proxy takes 1 MiB a request (client_max_body_size 1m). A replay chunk is
// sized as JSON, then sent as a string inside JSON, so escaping can double it:
// at half the limit a chunk can never be refused (413) and retried forever.
export const REPLAY_CHUNK_BYTES = 500_000;

let op = null;
let lastPage = '';
let landing = {};

/**
 * Start analytics once per page. Returns true when it started.
 *
 * `env` is the site's build env (`import.meta.env`): VITE_OPENPANEL_CLIENT_ID,
 * and VITE_OPENPANEL_API_URL / VITE_OPENPANEL_SCRIPT_URL only to point a local
 * build somewhere other than its own `/_analytics`. Off without a client id,
 * and in a dev build unless VITE_ANALYTICS_DEV=1.
 */
export function initAnalytics(product, env = {}, { replay = true } = {}) {
  if (op || typeof window === 'undefined') return false;
  const clientId = env.VITE_OPENPANEL_CLIENT_ID;
  const apiUrl = env.VITE_OPENPANEL_API_URL || SAME_ORIGIN;
  const scriptUrl = env.VITE_OPENPANEL_SCRIPT_URL || `${SAME_ORIGIN}/op1.js`;
  if (!clientId || (env.DEV && !truthy(env.VITE_ANALYTICS_DEV))) return false;
  window.op = window.op || function (...args) { (window.op.q = window.op.q || []).push(args); };
  op = (...args) => window.op(...args);
  op('init', {
    clientId,
    apiUrl: String(apiUrl).replace(/\/$/, ''),
    trackScreenViews: false, // ours below: scrubbed URLs, and hash routes too
    trackOutgoingLinks: true,
    trackAttributes: true,
    ...(replay ? { sessionReplay: {
      enabled: true, maskAllInputs: true, maskAllText: false, blockSelector: '[data-private]',
      maxPayloadBytes: REPLAY_CHUNK_BYTES,
    } } : {}),
  });
  op('setGlobalProperties', { product, webdriver: navigator.webdriver === true, internal: teamDevice() });
  // OpenPanel keeps no utm_* global, so the landing's ride on every event.
  landing = attribution(location.href);
  const script = document.createElement('script');
  script.async = true;
  script.defer = true;
  script.src = scriptUrl;
  document.head.appendChild(script);
  watchPages();
  return true;
}

/** A funnel or product event. Props are flat primitives; anything secret-shaped is dropped. */
export function track(event, props) {
  for (const listener of listeners) {
    try { listener(event, props); } catch { /* a listener never breaks the action that tracked */ }
  }
  if (op) op('track', event, { ...landing, ...cleanProps(props) });
}

const listeners = new Set();
/**
 * Hear every event this page tracks, whether or not analytics is sending (rewards
 * re-reads points after a confirmed action). Returns the unsubscribe.
 */
export function onTrack(listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Join this browser's events to a wallet. Call on every connect. */
export function identify(address, props) {
  if (op && address) op('identify', { profileId: String(address), properties: cleanProps(props) });
}

/** Wallet disconnected: later events are anonymous again. */
export function resetIdentity() {
  if (op) op('clear');
}

/** This browser is the team's: set once per site with `?internal=1`, cleared with `?internal=0`. */
function teamDevice() {
  try {
    const flag = new URLSearchParams(location.search).get('internal');
    if (flag === '1') localStorage.setItem(INTERNAL_KEY, '1');
    if (flag === '0') localStorage.removeItem(INTERNAL_KEY);
    return localStorage.getItem(INTERNAL_KEY) === '1';
  } catch {
    return false; // storage blocked
  }
}

function truthy(value) {
  return value === true || value === '1' || value === 'true';
}

function watchPages() {
  const page = () => {
    const at = location.pathname + location.search + location.hash;
    if (at === lastPage) return;
    lastPage = at;
    op('screenView', scrubUrl(location.href), { ...landing, __title: document.title });
  };
  for (const method of ['pushState', 'replaceState']) {
    const original = history[method];
    history[method] = function (...args) {
      const result = original.apply(this, args);
      page();
      return result;
    };
  }
  addEventListener('popstate', page);
  addEventListener('hashchange', page);
  page();
}

function attribution(href) {
  const out = {};
  try {
    for (const [name, value] of new URL(href).searchParams) if (ATTRIBUTION.test(name)) out[name.toLowerCase()] = value;
  } catch { /* not a URL */ }
  return out;
}

export function cleanProps(props) {
  if (!props) return undefined;
  const out = {};
  for (const [name, value] of Object.entries(props)) {
    if (SECRET_KEY.test(name)) continue;
    if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) out[name] = value;
  }
  return out;
}

/** A URL loses its credential-shaped query params; everything else is kept. */
export function scrubUrl(value) {
  if (typeof value !== 'string' || !/^https?:/.test(value)) return value;
  try {
    const url = new URL(value);
    for (const name of [...url.searchParams.keys()]) {
      if (SECRET_PARAM.test(name)) url.searchParams.delete(name);
    }
    return url.toString();
  } catch {
    return value;
  }
}
