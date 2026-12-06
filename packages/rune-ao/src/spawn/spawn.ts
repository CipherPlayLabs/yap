/**
 * Spawn a process from the browser with a vanity id.
 *
 * A HyperBEAM process id is base64url(sha256(spawn signature)) -- measured on
 * hyperbeam.tylerw.ai -- so a throwaway RSA key signs the same definition again
 * and again until the id starts with `prefix`. The key is never stored: whatever
 * the process needs to know about its owner must be a definition tag.
 */
import { addressOf, b64url, idOf, prepare, sealed } from './httpsig';

export interface Grind { id: string; tries: number; ms: number }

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
  const { node, lua, tags, prefix, ignoreCase = false, executionDevice = 'lua@5.3a', onProgress } = options;
  const started = performance.now();
  const scheduler = await nodeAddress(node);
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-512' },
    true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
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
  // Lowercase: a definition travels as signed HTTP headers (deploy-dao.mjs).
  for (const [key, value] of Object.entries(tags)) definition[key.toLowerCase()] = value;
  const unsigned = prepare(definition, n);
  const { signature, tries } = await grind(jwk, new Uint8Array(unsigned.base), prefix, ignoreCase, onProgress);
  const id = idOf(signature);
  const headers = sealed(unsigned, signature);
  const body = unsigned.body ? new Uint8Array(unsigned.body) : undefined;
  let res: Response | null = null;
  for (const path of ['/~scheduler@1.0/schedule', '/schedule']) {
    res = await fetch(`${node}${path}`, { method: 'POST', headers, body });
    if (res.status !== 404) break;
  }
  if (!res || res.status !== 200) {
    throw new Error(`Spawn refused (${res?.status}): ${(await res?.text())?.slice(0, 300)}`);
  }
  return { id, tries, ms: Math.round(performance.now() - started) };
}

export { b64url };
