/**
 * Browser port of the spawn half of backend/native/hbclient.mjs: encode a process
 * definition the way HyperBEAM's httpsig@1.0 codec does, so it can be signed with
 * an RSA-PSS key and posted to `/~scheduler@1.0/schedule`.
 *
 * Kept byte-for-byte with backend/native/hbclient.mjs (toTabm, tabmToHttp, encodeAoTypes,
 * signatureBase). A difference anywhere changes the signature base and the node
 * answers `process_not_verified`. The signing itself happens in vanity.worker.ts.
 */
import { Buffer } from 'buffer';
import { createHash } from 'crypto';

const CRLF = '\r\n';
const MAX_HEADER_LENGTH = 4096;
const DERIVED_COMPONENTS = new Set(['method', 'target-uri', 'authority', 'scheme', 'request-target', 'path', 'query', 'query-param']);

export type Tabm = Buffer | { [key: string]: Tabm };
export type Value = string | number | boolean | null | Buffer | Value[] | { [key: string]: Value };

export const b64url = (buf: Uint8Array) => Buffer.from(buf).toString('base64')
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const b64urlDec = (s: string) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
const b64std = (buf: Uint8Array) => Buffer.from(buf).toString('base64');
export const sha256 = (b: Uint8Array): Buffer => Buffer.from(createHash('sha256').update(b).digest());

type Sf = { __sf: 'binary' | 'token' | 'string'; value: string | Buffer };
const sfString = (s: string) => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
function sfBareItem(v: Sf | string | number): string {
  if (typeof v === 'object' && v.__sf === 'binary') return ':' + b64std(v.value as Buffer) + ':';
  if (typeof v === 'object' && v.__sf === 'token') return String(v.value);
  if (typeof v === 'object' && v.__sf === 'string') return sfString(String(v.value));
  if (typeof v === 'number') return String(v);
  return sfString(String(v));
}
const sfStr = (s: string): Sf => ({ __sf: 'string', value: s });
const sfParams = (params: [string, Sf | number][]) => params.map(([k, v]) => ';' + k + '=' + sfBareItem(v)).join('');
const sfInnerList = (items: Sf[], params: [string, Sf | number][]) => '(' + items.map((i) => sfBareItem(i)).join(' ') + ')' + sfParams(params);
const sfDict = (entries: [string, string][]) => entries.map(([k, v]) => k + '=' + v).join(', ');

const binCmp = (a: string, b: string) => Buffer.compare(Buffer.from(a, 'binary'), Buffer.from(b, 'binary'));
const sortedKeys = (obj: object) => Object.keys(obj).sort(binCmp);

const encodeHeaderValue = (v: Buffer | string) => (Buffer.isBuffer(v) ? v.toString('latin1') : String(v))
  .replace(/\\/g, '\\\\').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
const URI_SAFE = /^[a-z0-9.\-_/?&]*$/;
function escapeKey(k: string) {
  if (URI_SAFE.test(k)) return k;
  let out = '';
  for (const byte of Buffer.from(k, 'utf8')) {
    const c = String.fromCharCode(byte);
    out += /[a-z0-9.\-_/?&]/.test(c) ? c : '%' + byte.toString(16).toUpperCase().padStart(2, '0');
  }
  return out;
}
const IS_ID = (k: string) => /^[a-zA-Z0-9_-]{43}$/.test(k);
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Buffer.isBuffer(v) && !Array.isArray(v);
const asBuf = (v: unknown) => (Buffer.isBuffer(v) ? v : Buffer.from(String(v)));

/** HyperBEAM v0.11 `ao-types`: a member per TYPE listing its keys, types and
 * keys each sorted by their bytes (as hbclient.mjs `encodeAoTypes`). */
const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
function encodeAoTypes(types: Record<string, string>) {
  const groups = new Map<string, string[]>();
  for (const key of Object.keys(types).sort(byBytes)) {
    const type = types[key];
    if (!groups.has(type)) groups.set(type, []);
    groups.get(type)!.push(key);
  }
  return [...groups.keys()].sort(byBytes).map((type) =>
    type + '=(' + groups.get(type)!.map((key) =>
      /^[ -~]*$/.test(key) ? sfString(key) : ':' + b64std(Buffer.from(key)) + ':'
    ).join(' ') + ')'
  ).join(', ');
}
function parseAoTypes(bin: unknown) {
  if (!bin) return {} as Record<string, string>;
  const s = String(Buffer.isBuffer(bin) ? bin.toString('utf8') : bin);
  const out: Record<string, string> = {};
  for (const m of s.matchAll(/([a-z0-9*_.-]+)=\(([^)]*)\)/g)) {
    for (const k of m[2].matchAll(/"((?:[^"\\]|\\.)*)"|:([A-Za-z0-9+/=]*):/g)) {
      const key = k[1] !== undefined ? k[1].replace(/\\(.)/g, '$1') : Buffer.from(k[2], 'base64').toString('utf8');
      out[key] = m[1];
    }
  }
  return out;
}

/** The v0.11 committer URI of an address (hbclient.mjs `committerUri`). */
function committerUri(address: string) {
  const lower = address.toLowerCase().replace(/_/g, '-');
  let mask = 0n;
  for (const c of address) mask = (mask << 1n) | ((c >= 'A' && c <= 'Z') || c === '_' ? 1n : 0n);
  return 'uri-did-ar-' + lower + (mask << 3n).toString(36).padStart(9, '0');
}

export function toTabm(value: Value): Tabm {
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  if (Array.isArray(value)) {
    const numbered: Record<string, Value> = {};
    value.forEach((v, i) => { numbered[String(i + 1)] = v; });
    const m = toTabm(numbered) as Record<string, Tabm>;
    const types = parseAoTypes(m['ao-types']);
    types['.'] = 'list';
    m['ao-types'] = Buffer.from(encodeAoTypes(types), 'utf8');
    return m;
  }
  if (isPlainObject(value)) {
    const types: Record<string, string> = {};
    const out: Record<string, Tabm> = {};
    for (const key of sortedKeys(value)) {
      if (key === 'commitments' || key === 'priv' || key.startsWith('priv/')) continue;
      const v = value[key] as Value;
      if (v === undefined) continue;
      if (typeof v === 'string' || Buffer.isBuffer(v) || Array.isArray(v) || isPlainObject(v)) out[key] = toTabm(v);
      else if (typeof v === 'number') {
        types[key] = Number.isInteger(v) ? 'integer' : 'float';
        out[key] = Buffer.from(String(v));
      } else if (typeof v === 'boolean' || v === null) {
        types[key] = 'atom';
        out[key] = Buffer.from(v === null ? 'null' : String(v));
      }
    }
    if (Object.keys(types).length) out['ao-types'] = Buffer.from(encodeAoTypes(types), 'utf8');
    return out;
  }
  return Buffer.from(String(value), 'utf8');
}

function inlineKey(msg: Record<string, Tabm>) {
  const explicit = msg['ao-body-key'];
  if (explicit !== undefined) return { extra: {}, key: String(explicit) };
  if (Object.prototype.hasOwnProperty.call(msg, 'body')) return { extra: {}, key: 'body' };
  if (Object.prototype.hasOwnProperty.call(msg, 'data')) return { extra: { 'ao-body-key': Buffer.from('data') }, key: 'data' };
  return { extra: {}, key: 'body' };
}

function groupMaps(map: Record<string, Tabm>, parent: string, top: Record<string, Tabm>): Record<string, Tabm> {
  const flattened: Record<string, Buffer> = {};
  for (const key of sortedKeys(map)) {
    const value = map[key];
    const flatK = parent === '' ? key : parent + '/' + key;
    if (isPlainObject(value)) {
      if (Object.keys(value).length === 0) top[flatK] = { 'ao-types': Buffer.from('empty-message') };
      else top = groupMaps(value as Record<string, Tabm>, flatK, top);
    } else {
      const buf = asBuf(value);
      if (key === 'content-disposition' || buf.length > MAX_HEADER_LENGTH) top[flatK] = buf;
      else flattened[key] = buf;
    }
  }
  if (Object.keys(flattened).length === 0) return top;
  if (parent === '') return Object.assign({}, top, flattened);
  top[parent] = flattened;
  return top;
}

function encodeFlatMsg(msg: Record<string, Tabm>) {
  const headers = sortedKeys(msg).filter((k) => k !== 'body' && k !== 'priv')
    .map((k) => Buffer.concat([Buffer.from(k + ': '), asBuf(msg[k])]));
  const parts: Buffer[] = [];
  headers.forEach((b, i) => { if (i > 0) parts.push(Buffer.from(CRLF)); parts.push(b); });
  const head = Buffer.concat(parts);
  const body = msg.body === undefined ? Buffer.alloc(0) : asBuf(msg.body);
  if (body.length === 0) return head;
  return Buffer.concat([head, Buffer.from(CRLF + CRLF), body]);
}

function encodeBodyPart(partName: string, part: Tabm, inlKey: string) {
  const disposition = partName === inlKey ? 'inline' : `form-data;name="${partName}"`;
  if (isPlainObject(part)) {
    return encodeFlatMsg(Object.assign({}, part as Record<string, Tabm>, { 'content-disposition': Buffer.from(disposition) }));
  }
  return Buffer.concat([Buffer.from('content-disposition: ' + disposition + CRLF + CRLF), asBuf(part)]);
}

function tabmToHttp(tabm: Record<string, Tabm>) {
  const stripped: Record<string, Tabm> = {};
  for (const k of Object.keys(tabm)) {
    if (['commitments', 'signature', 'signature-input', 'priv'].includes(k)) continue;
    stripped[IS_ID(k) ? escapeKey(k) : k] = tabm[k];
  }
  const { extra, key: inlKey } = inlineKey(stripped);
  const headers: Record<string, Buffer> = { ...(extra as Record<string, Buffer>) };
  const bodyMap: Record<string, Tabm> = {};
  for (const key of sortedKeys(stripped)) {
    const value = stripped[key];
    if (key === 'body' || key === inlKey || isPlainObject(value)) { bodyMap[key] = value; continue; }
    const buf = asBuf(value);
    if (buf.length <= MAX_HEADER_LENGTH) headers[key] = buf;
    else bodyMap[key] = buf;
  }
  const grouped = groupMaps(bodyMap, '', {});
  const gKeys = sortedKeys(grouped);
  let body: Buffer | null = null;
  if (gKeys.length === 1 && gKeys[0] === inlKey && Buffer.isBuffer(grouped[inlKey])) {
    body = grouped[inlKey] as Buffer;
  } else if (gKeys.length > 0) {
    const parts = gKeys.map((k) => {
      const v = grouped[k];
      if (isPlainObject(v) && Object.keys(v).length === 1 && Object.prototype.hasOwnProperty.call(v, 'body')) {
        return encodeBodyPart(k + '/body', v, 'body');
      }
      return encodeBodyPart(k, v, inlKey);
    });
    const joined: Buffer[] = [];
    parts.forEach((p, i) => { if (i > 0) joined.push(Buffer.from(CRLF)); joined.push(p); });
    const boundary = b64url(sha256(Buffer.concat(joined)));
    const marked: Buffer[] = [];
    parts.forEach((p, i) => { if (i > 0) marked.push(Buffer.from(CRLF)); marked.push(Buffer.from('--' + boundary + CRLF), p); });
    body = Buffer.concat([Buffer.concat(marked), Buffer.from(CRLF + '--' + boundary + '--')]);
    headers['content-type'] = Buffer.from(`multipart/form-data; boundary="${boundary}"`);
  }
  const outHeaders: Record<string, string> = {};
  for (const k of Object.keys(headers)) outHeaders[k] = encodeHeaderValue(headers[k]);
  if (body && body.length) outHeaders['content-digest'] = 'sha-256=:' + b64std(sha256(body)) + ':';
  return { headers: outHeaders, body };
}

const addDerivedSpecifiers = (keys: string[]) => keys.map((k) => {
  const bare = k.startsWith('@') ? k.slice(1) : k;
  return DERIVED_COMPONENTS.has(bare) ? '@' + bare : bare;
});

function signatureBase(encHeaders: Record<string, string>, committed: string[], params: [string, Sf | number][]) {
  const lines = committed.map((name) => {
    if (encHeaders[name] === undefined) throw new Error('missing_key_for_signature_component_line: ' + name);
    return `"${name}": ${encHeaders[name]}`;
  });
  const paramsLine = sfInnerList(addDerivedSpecifiers(committed).map((k) => sfStr(k)), params);
  return Buffer.from(lines.join('\n') + '\n"@signature-params": ' + paramsLine, 'utf8');
}

/** Everything a signature needs, with the signature itself still to come. */
export interface Unsigned {
  headers: Record<string, string>;
  body: Uint8Array | null;
  base: Uint8Array;
  committed: string[];
  params: [string, Sf | number][];
}

/** Encode `msg` for the RSA key whose modulus is `n` (base64url), in v0.11's
 * httpsig form: committer-URI keyid, `public-key` parameter, no nested hmacs. */
export function prepare(msg: Record<string, Value>, n: string): Unsigned {
  const { headers, body } = tabmToHttp(toTabm(msg) as Record<string, Tabm>);
  const committed = sortedKeys(headers).filter((k) => k !== 'signature' && k !== 'signature-input');
  const params: [string, Sf | number][] = [
    ['alg', sfStr('rsa-pss-sha512')], ['bundle', sfStr('true')],
    ['keyid', sfStr(committerUri(addressOf(n)))], ['public-key', sfStr(n)],
  ];
  return { headers, body, base: signatureBase(headers, committed, params), committed, params };
}

/** The id HyperBEAM gives a message carrying exactly this signature. */
export const idOf = (signature: Uint8Array) => b64url(sha256(signature));

/** The final request headers once `signature` is known. */
export function sealed(u: Unsigned, signature: Uint8Array) {
  const name = 'comm-' + idOf(signature).toLowerCase();
  return {
    ...u.headers,
    signature: sfDict([[name, ':' + b64std(signature) + ':']]),
    'signature-input': sfDict([[name, sfInnerList(addDerivedSpecifiers(u.committed).map((k) => sfStr(k)), u.params)]]),
  };
}

/** Arweave address of an RSA modulus. */
export const addressOf = (n: string) => b64url(sha256(b64urlDec(n)));
