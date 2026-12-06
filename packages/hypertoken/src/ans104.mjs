/** ANS-104 data items, verified in a browser or Node: RSA-PSS by WebCrypto,
 * Ed25519 by @noble/curves (not every browser's WebCrypto has it). */
import { ed25519 } from '@noble/curves/ed25519.js';

const utf8 = new TextEncoder();
export const b64uDecode = value => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
export const b64uEncode = value => btoa(String.fromCharCode(...value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const join = parts => {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
};

async function hash384(bytes) { return new Uint8Array(await crypto.subtle.digest('SHA-384', bytes)); }

/** ANS-104 signs the Arweave deep hash, not JSON or a header digest. */
export async function deepHash(value) {
  if (Array.isArray(value)) {
    let hash = await hash384(utf8.encode(`list${value.length}`));
    for (const part of value) hash = await hash384(join([hash, await deepHash(part)]));
    return hash;
  }
  return hash384(join([await hash384(utf8.encode(`blob${value.length}`)), await hash384(value)]));
}

export function avroInteger(value) {
  let n = value * 2;
  const out = [];
  do { out.push((n & 127) | (n > 127 ? 128 : 0)); n >>>= 7; } while (n);
  return Uint8Array.from(out);
}

/** Tags as ANS-104 serialises them: an Avro array of {name, value}, in order. */
export function avroTags(tags) {
  if (!tags.length) return new Uint8Array();
  const out = [avroInteger(tags.length)];
  for (const { name, value } of tags) {
    for (const text of [name, value]) {
      const bytes = utf8.encode(text);
      out.push(avroInteger(bytes.length), bytes);
    }
  }
  out.push(Uint8Array.of(0));
  return join(out);
}

/** The address of an ANS-104 owner (an RSA modulus or an Ed25519 key, base64url). */
export async function ownerAddress(owner) {
  return b64uEncode(new Uint8Array(await crypto.subtle.digest('SHA-256', b64uDecode(owner))));
}

/** ANS-104 signature types by the commitment `type` HyperBEAM reports. */
const SIG_TYPES = { 'rsa-pss-sha256': '1', 'ed25519-sha512': '2' };

/** True when `signature` is `owner`'s signature over the item's deep hash. */
export async function verifyItem({ type, owner, signature, target = new Uint8Array(), anchor = new Uint8Array(),
  tags, data = new Uint8Array() }) {
  const sigType = SIG_TYPES[type];
  if (!sigType) return false;
  const ownerBytes = b64uDecode(owner);
  const message = await deepHash([utf8.encode('dataitem'), utf8.encode('1'), utf8.encode(sigType),
    ownerBytes, target, anchor, tags, data]);
  if (sigType === '2') {
    if (ownerBytes.length !== 32) return false;
    return ed25519.verify(b64uDecode(signature), message, ownerBytes);
  }
  const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: owner, e: 'AQAB', alg: 'PS256', ext: true },
    { name: 'RSA-PSS', hash: 'SHA-256' }, false, ['verify']);
  return crypto.subtle.verify({ name: 'RSA-PSS', saltLength: 32 }, key, b64uDecode(signature), message);
}
