/**
 * Spawn a process from the browser with a vanity id.
 *
 * The spawn is one signed ANS-104 item (ans104.ts, the browser port of
 * hbclient.mjs `signSpawn`), POSTed as application/ans104: a node that
 * verifies a process replays it from its Arweave-archived spawn, and a node
 * never archives an httpsig one. Its id is base64url(sha256(signature)), so a
 * throwaway RSA-4096 key re-signs the item's deep hash again and again until
 * the id starts with `prefix`. The key is never stored: whatever the process
 * needs to know about its owner must be a definition tag.
 *
 * Under gas the key pays for its spawn and for its processes' outbox, so a
 * caller makes it first (`throwawayKey`), funds it, then passes it as `key`.
 */
import { addressOf, b64url } from './httpsig.ts';
import { signSpawn, webCryptoSigner, withRootSignature } from './ans104.ts';
import { announceGasRequired, gasRequiredFrom, isGasRefusal } from '../lib/gas.mjs';

export interface Grind { id: string; tries: number; ms: number }

/** A one-off spawn key: its private JWK and its address. */
export interface ThrowawayKey { jwk: JsonWebKey; address: string }

/** A fresh RSA-PSS key to spawn with; never stored. 4096-bit: an ANS-104
 * (Arweave) signature needs it. */
export async function throwawayKey(): Promise<ThrowawayKey> {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-PSS', modulusLength: 4096, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  return { jwk, address: addressOf(jwk.n as string) };
}

export interface SpawnOptions {
  node: string;
  /**
   * The module, or a builder for one that must name its own spawner and
   * scheduler (a lua@5.3b/c bootstrap). The spawner is the throwaway key.
   */
  lua: string | ((context: { owner: string; scheduler: string }) => string);
  tags: Record<string, string>;
  prefix: string;
  ignoreCase?: boolean;
  executionDevice?: string;
  onProgress?: (tries: number) => void;
  /** The key to spawn with (one already funded for gas); a fresh one by default. */
  key?: ThrowawayKey;
  /** The spawn's `App-Name`. */
  appName?: string;
}

async function nodeAddress(node: string) {
  const res = await fetch(`${node}/~meta@1.0/info/scheduler-address`, { headers: { accept: 'text/plain' } });
  const text = (await res.text()).trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(text)) throw new Error(`${node} did not report its address`);
  return text;
}

function grind(jwk: JsonWebKey, base: Uint8Array, prefix: string, ignoreCase: boolean,
  onProgress?: (tries: number) => void): Promise<{ signature: Uint8Array; tries: number }> {
  const count = Math.max(1, Math.min(16, navigator.hardwareConcurrency || 4));
  const workers: Worker[] = [];
  let tries = 0;
  return new Promise((resolve, reject) => {
    const stop = () => workers.forEach((w) => w.terminate());
    for (let i = 0; i < count; i += 1) {
      const worker = new Worker(new URL('./vanity.worker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = (event) => {
        if (event.data.type === 'progress') {
          tries += event.data.tries;
          onProgress?.(tries);
        } else if (event.data.type === 'found') {
          stop();
          resolve({ signature: event.data.signature, tries: tries + event.data.tries });
        }
      };
      worker.onerror = (event) => { stop(); reject(new Error(event.message || 'Vanity worker failed')); };
      worker.postMessage({ jwk, base, prefix, ignoreCase });
      workers.push(worker);
    }
  });
}

export async function spawnVanity(options: SpawnOptions): Promise<Grind> {
  const { node, lua, tags, prefix, ignoreCase = false, executionDevice = 'lua@5.3a', onProgress, appName = 'Paralith' } = options;
  const started = performance.now();
  const scheduler = await nodeAddress(node);
  const { jwk } = options.key ?? await throwawayKey();
  const n = jwk.n as string;
  const module = typeof lua === 'function' ? lua({ owner: addressOf(n), scheduler }) : lua;
  const definition: Record<string, string | string[] | Record<string, string>> = {
    device: 'process@1.0',
    type: 'Process',
    'scheduler-device': 'scheduler@1.0',
    'execution-device': executionDevice,
    'scheduler-location': scheduler,
    authority: [addressOf(n), scheduler],
    'random-seed': String(Math.floor(Math.random() * 1e9)),
    module: { 'content-type': 'application/lua', body: module },
  };
  // Lowercase, as node.mjs: the launchpads check these spellings.
  for (const [key, value] of Object.entries(tags)) definition[key.toLowerCase()] = value;
  // The tags an explorer indexes a process by (node.mjs spawnVanity).
  Object.assign(definition, { 'data-protocol': 'ao', variant: 'ao.N.1', scheduler, 'app-name': appName });
  let signed = await signSpawn(definition, await webCryptoSigner(jwk));
  let tries = 1;
  if (prefix) {
    const found = await grind(jwk, new Uint8Array(signed.signatureData), prefix, ignoreCase, onProgress);
    signed = withRootSignature(signed, found.signature);
    tries = found.tries;
  }
  const { id } = signed;
  let res: Response | null = null;
  for (const path of ['/~scheduler@1.0/schedule', '/schedule']) {
    res = await fetch(`${node}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/ans104', accept: 'application/json' },
      body: new Uint8Array(signed.bytes),
    });
    if (res.status !== 404) break;
  }
  // The payer is this one-off key: on a node charging gas it is funded first.
  if (res && isGasRefusal(res)) throw announceGasRequired(await gasRequiredFrom(res, { node, account: addressOf(n) }));
  if (!res || res.status !== 200) {
    throw new Error(`Spawn refused (${res?.status}): ${(await res?.text())?.slice(0, 300)}`);
  }
  const answered = await res.json().then((j) => j?.process, () => null) ?? res.headers.get('process');
  if (answered && answered !== id) throw new Error(`Spawn identity mismatch: expected ${id}, received ${answered}`);
  return { id, tries, ms: Math.round(performance.now() - started) };
}

export { b64url };
