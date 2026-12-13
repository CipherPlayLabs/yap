/// <reference lib="webworker" />
/**
 * Grinds RSA-PSS signatures (SHA-256, 32-byte salt: an ANS-104 item's) over one
 * fixed deep hash -- the spawn item's signature data -- until the item id
 * -- base64url(sha256(signature)) -- starts with the wanted prefix. (Not a suffix:
 * the last of 43 characters carries only 4 bits, so it is one of 16 values and
 * `win` or `yap` can never end an id.) PSS salts every
 * signature at random, so each attempt is a fresh id and nothing else changes.
 */
interface Job { jwk: JsonWebKey; base: Uint8Array<ArrayBuffer>; prefix: string; ignoreCase: boolean }

const b64url = (bytes: Uint8Array) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 1) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

self.onmessage = async (event: MessageEvent<Job>) => {
  const { jwk, base, prefix, ignoreCase } = event.data;
  const { alg: _alg, key_ops: _ops, ...bare } = jwk;
  const key = await crypto.subtle.importKey('jwk', bare, { name: 'RSA-PSS', hash: 'SHA-256' }, false, ['sign']);
  const want = ignoreCase ? prefix.toLowerCase() : prefix;
  let tries = 0;
  for (;;) {
    const signature = new Uint8Array(await crypto.subtle.sign({ name: 'RSA-PSS', saltLength: 32 }, key, base));
    const id = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', signature)));
    tries += 1;
    if ((ignoreCase ? id.toLowerCase() : id).startsWith(want)) {
      // Only the tries not yet reported as progress, so the caller's sum is exact.
      self.postMessage({ type: 'found', id, signature, tries: tries % 100 });
      return;
    }
    if (tries % 100 === 0) self.postMessage({ type: 'progress', tries: 100 });
  }
};
