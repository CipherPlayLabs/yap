/**
 * Browser port of the ANS-104 spawn in backend/native/hbclient.mjs (`signSpawn`)
 * and backend/native/ans104-message.mjs (`signAns104Message`): a process
 * definition as one signed ANS-104 item carrying its module inline, signed by a
 * WebCrypto key. Runs unchanged in Node, which is how it is tested
 * (backend/native/ans104-browser-spawn.test.mjs).
 *
 * A spawn must be ANS-104: a node that verifies a process replays it from its
 * Arweave-archived spawn, and a node never archives an httpsig one.
 *
 * Kept in step with ans104-message.mjs: the same tag names, child encoding and
 * bundle map. A difference in an anonymous child changes its id and the
 * node answers `invalid_commitments`; the test compares the two.
 */
import { Buffer } from 'buffer';
import { createHash } from 'crypto';
import { toTabm, type Tabm, type Value } from './httpsig.ts';

export interface Tag { name: string; value: string }
export interface Item { id: string; bytes: Buffer; tags: Tag[] }
/** A signed spawn: the root last in `items`. `signatureData` is the root's
 * deep hash, what a vanity grind re-signs. */
export interface SignedSpawn { id: string; bytes: Buffer; items: Item[]; signatureData: Buffer }
/** An RSA-4096 key: its 512-byte modulus and RSA-PSS (SHA-256, salt 32) over a deep hash. */
export interface Ans104Signer { owner: Uint8Array; sign(message: Uint8Array): Promise<Uint8Array> }

const SIG = 512;
const OWNER = 512;
const sha = (alg: string, b: Uint8Array) => Buffer.from(createHash(alg).update(b).digest());
const b64url = (b: Uint8Array) => Buffer.from(b).toString('base64')
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

function deepHash(value: Uint8Array | Uint8Array[]): Buffer {
  if (Array.isArray(value)) {
    let acc = sha('sha384', Buffer.from(`list${value.length}`));
    for (const chunk of value) acc = sha('sha384', Buffer.concat([acc, deepHash(chunk)]));
    return acc;
  }
  return sha('sha384', Buffer.concat([sha('sha384', Buffer.from(`blob${value.length}`)), sha('sha384', value)]));
}

/** Avro long: zigzag, then 7-bit groups. Only non-negative counts and lengths here. */
function avroLong(n: number) {
  const bytes: number[] = [];
  let v = n * 2;
  while (v > 0x7f) { bytes.push((v % 0x80) | 0x80); v = Math.floor(v / 0x80); }
  bytes.push(v);
  return Buffer.from(bytes);
}

function encodeTags(tags: Tag[]) {
  if (!tags.length) return Buffer.alloc(0);
  const parts = [avroLong(tags.length)];
  for (const { name, value } of tags) {
    for (const s of [name, value]) { const b = Buffer.from(s, 'utf8'); parts.push(avroLong(b.length), b); }
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeUInt32LE(n % 2 ** 32, 0); b.writeUInt32LE(Math.floor(n / 2 ** 32), 4); return b; };
const u256 = (n: number) => { const b = Buffer.alloc(32); b.writeUInt32LE(n, 0); return b; };

function signatureData(owner: Uint8Array, target: Buffer, tagBytes: Buffer, data: Buffer) {
  return deepHash([Buffer.from('dataitem'), Buffer.from('1'), Buffer.from('1'), owner, target, Buffer.alloc(0), tagBytes, data]);
}

function layout(signature: Uint8Array, owner: Uint8Array, target: Buffer, tags: Tag[], tagBytes: Buffer, data: Buffer) {
  return Buffer.concat([
    Buffer.from([1, 0]), signature, owner,
    target.length ? Buffer.concat([Buffer.from([1]), target]) : Buffer.from([0]),
    Buffer.from([0]),
    u64(tags.length), u64(tagBytes.length), tagBytes, data,
  ]);
}

// Tag names as explorers spell them (ans104-message.mjs `names`).
const NAMES = new Map(Object.entries({
  type: 'Type', module: 'Module', scheduler: 'Scheduler', name: 'Name', ticker: 'Ticker',
  variant: 'Variant', 'data-protocol': 'Data-Protocol', 'content-type': 'Content-Type',
  url: 'Url', nonce: 'Nonce', 'time-to-live': 'Time-To-Live', authority: 'Authority', 'app-name': 'App-Name',
}));

/** `signAns104Message`: a message with inline bundle-map children, each
 * independently signed but for lists and the manifest (anonymous: authenticated
 * by the parent's signature). Returns the root and every signed item, root last. */
export async function signAns104Message(message: Record<string, Value>, signer: Ans104Signer) {
  if (signer.owner.length !== OWNER) throw new Error('An ANS-104 spawn is signed by a 4096-bit RSA key');
  const items: Item[] = [];
  let rootData: Buffer = Buffer.alloc(0);
  const item = async (tags: Tag[], data: Buffer, target?: string, anonymous = false): Promise<Item> => {
    const targetBytes = target ? Buffer.from(target.replace(/-/g, '+').replace(/_/g, '/'), 'base64') : Buffer.alloc(0);
    const tagBytes = encodeTags(tags);
    const owner = anonymous ? Buffer.alloc(OWNER) : signer.owner;
    const hash = signatureData(owner, targetBytes, tagBytes, data);
    rootData = hash;
    const signature = anonymous ? Buffer.alloc(SIG) : Buffer.from(await signer.sign(hash));
    const signed = { id: b64url(sha('sha256', anonymous ? hash : signature)), bytes: layout(signature, owner, targetBytes, tags, tagBytes, data), tags };
    if (!anonymous) items.push(signed);
    return signed;
  };
  const bundle = async (children: Record<string, Item>) => {
    const entries = Object.entries(children).sort(([a], [b]) => byBytes(a, b));
    const json = `{${entries.map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value.id)}`).join(',')}}`;
    const manifest = await item([{ name: 'data-protocol', value: 'bundle-map' }, { name: 'variant', value: '0.0.1' }], Buffer.from(json), undefined, true);
    const all = [manifest, ...entries.map(([, value]) => value)];
    return { manifest: manifest.id, data: Buffer.concat([u256(all.length),
      ...all.flatMap((value) => [u256(value.bytes.length), Buffer.from(value.id.replace(/-/g, '+').replace(/_/g, '/'), 'base64')]),
      ...all.map((value) => value.bytes)]) };
  };
  const encode = async (tabm: Tabm): Promise<Item> => {
    if (Buffer.isBuffer(tabm)) return item([{ name: 'ao-type', value: 'binary' }], tabm, undefined, true);
    const tags: Tag[] = [];
    const children: Record<string, Item> = {};
    const anonymous = /list=\("\."\)/.test(tabm['ao-types']?.toString() ?? '');
    let data: Buffer = Buffer.alloc(0);
    let target: string | undefined;
    const dataKey = ['body', 'data'].find((k) => Buffer.isBuffer(tabm[k]) && (tabm[k] as Buffer).length > 0);
    for (const key of Object.keys(tabm).sort(byBytes)) {
      const value = tabm[key];
      if (key === dataKey) {
        data = value as Buffer;
        if (key !== 'data') tags.push({ name: 'ao-data-key', value: key });
      } else if (key === 'target' && Buffer.isBuffer(value) && /^[A-Za-z0-9_-]{43}$/.test(value.toString())) {
        target = value.toString();
      } else if (!Buffer.isBuffer(value) || !Buffer.from(value.toString('utf8'), 'utf8').equals(value) || value.length > 1024) {
        const child = await encode(value);
        children[key] = child;
        if (key === 'module') tags.push({ name: 'Module', value: `ao:${child.id}` });
      } else {
        tags.push({ name: NAMES.get(key) ?? key, value: value.toString('utf8') });
      }
    }
    if (Object.keys(children).length) {
      if (tags.some((tag) => /^ao:/.test(tag.value) && !(tag.name === 'Module' && children.module))) {
        throw new Error('External links and inline children require a complete message definition');
      }
      if (dataKey) children[dataKey] = await encode(data);
      const at = tags.findIndex((t) => t.name === 'ao-data-key');
      if (at >= 0) tags.splice(at, 1);
      const packed = await bundle(children);
      tags.push({ name: 'bundle-format', value: 'binary' }, { name: 'bundle-version', value: '2.0.0' },
        { name: 'bundle-map', value: packed.manifest });
      data = packed.data;
    }
    return item(tags, data, target, anonymous);
  };
  const root = await encode(toTabm(message));
  // The root is signed last, so the last deep hash computed is its own.
  return { id: root.id, bytes: root.bytes, items, signatureData: rootData };
}

/** `signSpawn` (hbclient.mjs): the authority list as one structured-field
 * string, `App-Name` Paralith unless named, and the Lua as the module item's
 * data (a nested `body` over 3,072 bytes fails its signature on the node). */
export function signSpawn(proc: Record<string, Value>, signer: Ans104Signer): Promise<SignedSpawn> {
  const definition: Record<string, Value> = { ...proc };
  if (Array.isArray(proc.authority) && proc.authority.every((v) => typeof v === 'string')) {
    definition.authority = proc.authority.map((v) => JSON.stringify(v)).join(', ');
  }
  definition['app-name'] ??= 'Paralith';
  const module = proc.module as Record<string, Value> | undefined;
  if (module && typeof module.body === 'string' && module.data === undefined) {
    const { body, ...rest } = module;
    definition.module = { ...rest, data: body };
  }
  return signAns104Message(definition, signer);
}

/** `signed` with its root carrying `signature` instead (a vanity grind's result). */
export function withRootSignature(signed: SignedSpawn, signature: Uint8Array): SignedSpawn {
  if (signature.length !== SIG) throw new Error('An ANS-104 RSA signature is 512 bytes');
  const bytes = Buffer.from(signed.bytes);
  Buffer.from(signature).copy(bytes, 2);
  const id = b64url(sha('sha256', signature));
  const root = signed.items[signed.items.length - 1];
  return { ...signed, id, bytes, items: [...signed.items.slice(0, -1), { ...root, id, bytes }] };
}

/** A WebCrypto signer for an RSA-4096 JWK. */
export async function webCryptoSigner(jwk: JsonWebKey): Promise<Ans104Signer> {
  const { alg: _alg, key_ops: _ops, ...bare } = jwk;
  const key = await crypto.subtle.importKey('jwk', bare, { name: 'RSA-PSS', hash: 'SHA-256' }, false, ['sign']);
  return {
    owner: Buffer.from((jwk.n as string).replace(/-/g, '+').replace(/_/g, '/'), 'base64'),
    sign: async (message) => new Uint8Array(await crypto.subtle.sign({ name: 'RSA-PSS', saltLength: 32 }, key, Uint8Array.from(message))),
  };
}
