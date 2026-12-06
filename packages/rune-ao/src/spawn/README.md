# Browser spawn and vanity process IDs — `@runerealm/ao/spawn`

Spawns a Lua process on a HyperBEAM node straight from a browser, with a process
ID that starts with a chosen prefix. Used by Yap (`products/yap/src/Create.tsx`,
prefix `yap`) and Rugless (`products/rugless/src/Launch.tsx`, prefix `win`).

| File | Role |
|---|---|
| `httpsig.ts` | Browser port of the spawn half of `backend/native/hbclient.mjs`: TABM encoding, `httpsig@1.0` HTTP encoding, nested hmac commitments, RFC 9421 signature base. No signing. |
| `vanity.worker.ts` | One grinding thread (Web Worker): RSA-PSS signs a fixed base until the ID matches. |
| `spawn.ts` | `spawnVanity()`: builds the definition, runs the workers, POSTs the spawn. The package export `./spawn`. |
| `node.mjs` / `grind-worker.mjs` | The Node grinder (`worker_threads`, `node:crypto`) over the same `httpsig.ts`. Used by `backend/native/deploy-dao.mjs` and the Rugless scripts. |
| `crypto.d.ts` | Types for `crypto`, which the browser build aliases to crypto-browserify (`vite-plugin-node-polyfills`). |

The consuming app must include the `crypto` and `buffer` polyfills (see
`products/yap/vite.config.ts`).

## How the ID is made

Measured on hyperbeam.tylerw.ai:

- **Process ID = base64url(sha256(spawn RSA-PSS signature)).** It is the hash of
  the signature, not of the definition.
- RSA-PSS salts every signature at random. Re-signing the **same** encoded
  definition yields a new, equally valid signature, and so a new ID.

So grinding is:

1. Encode the definition once (`prepare()` → signature base).
2. Generate a throwaway 2048-bit RSA-PSS/SHA-512 key, export it as JWK.
3. Start `min(16, navigator.hardwareConcurrency || 4)` workers. Each signs the
   base with `saltLength: 64`, hashes the signature, and stops when the ID matches.
4. Seal the headers with the winning signature (`sealed()`) and POST to
   `/~scheduler@1.0/schedule` (falls back to `/schedule` on 404). Anything but
   200 throws `Spawn refused (<status>): …`.
5. Return the ID computed locally with `idOf(signature)`.

The node allows CORS from any origin, so the browser posts directly. The ID is
computed locally rather than read from the `process` response header.

## API

```ts
import { spawnVanity } from '@runerealm/ao/spawn';

const { id, tries, ms } = await spawnVanity({
  node: 'https://hyperbeam.tylerw.ai',
  lua: moduleSource,              // full Lua bundle, sent as the module body
  tags: { 'Dao-Admin': wallet },  // definition tags; keys are lowercased
  prefix: 'yap',
  ignoreCase: true,
  onProgress: (tries) => {},
});
```

| Option | Type | Default | Meaning |
|---|---|---|---|
| `node` | string | required | Node base URL, no trailing slash. |
| `lua` | string | required | Module source; becomes `module` with `content-type: application/lua`. |
| `tags` | `Record<string,string>` | required | Extra definition fields. Each key is lowercased (mixed case breaks `process_not_verified`). |
| `prefix` | string | required | Required start of the ID. |
| `ignoreCase` | boolean | `false` | Compare the lowercased ID with the lowercased prefix. |
| `executionDevice` | string | `lua@5.3a` | `execution-device` of the process. |
| `onProgress` | `(tries) => void` | — | Called as workers report, every 100 signatures per worker. |

Returns `{ id, tries, ms }` (`ms` covers key generation, grinding and the POST).

The definition `spawnVanity` builds (same shape as `hbclient.spawnProcess`):

| Field | Value |
|---|---|
| `device` / `type` | `process@1.0` / `Process` |
| `scheduler-device` | `scheduler@1.0` |
| `execution-device` | `executionDevice` |
| `scheduler-location` | the node's address from `/~meta@1.0/info/address` |
| `authority` | `[throwaway key's address, scheduler]` |
| `random-seed` | random integer string |
| `module` | `{ content-type: application/lua, body: lua }` |
| your `tags` | lowercased keys |

## Prefix only, and the odds

An ID can only be ground to **start** with a string. It cannot **end** with
`win` or `yap`: the ID is 32 bytes as 43 base64url characters, and the 43rd
character carries only 4 bits, so it is always one of
`A E I M Q U Y c g k o s w 0 4 8`.

| Prefix | Odds per signature | Mean time, 8 threads at ~830 sig/s each |
|---|---|---|
| `yap`, `ignoreCase: true` (Yap) | 1 in 32,768 (each letter matches 2 of 64) | ~5 s |
| `win`, exact (Rugless) | 1 in 262,144 (64³) | ~40 s |

General rule: `64^-n` for an exact prefix of length `n`; each letter counts
`1/32` instead of `1/64` with `ignoreCase`. Throughput was measured at about
830 signatures/s per thread (WebCrypto, 2048-bit). The time is an average;
the number of tries is geometric, so some runs take several times longer.

Key size: 2048-bit is the floor. A 1024-bit key cannot produce an
`rsa-pss-sha512` signature with a 64-byte salt.

## Security notes

- **The throwaway key is never stored.** It lives in memory and in the workers,
  which are terminated once a match is found. Nobody can sign as the spawner
  afterwards, even though its address is in `authority`.
- **Anything the process must know about its owner goes in a definition tag.**
  Yap passes the connected wallet as `Dao-Admin`; without it, `dao.lua` would make
  the unreachable throwaway address the admin.
- **The ID commits to the whole definition**, module body included: the signature
  base covers every encoded field. Changing the code or any tag means a new ID.
- **A prefix proves nothing.** Anyone can grind `win` or `yap` in under a minute.
  It is branding. To trust a process, check its definition (for example its module
  bytes at `/<pid>/module/body`), not its ID.
- The key is generated `extractable` because it must be exported as JWK to reach
  the workers.

## Verifying against `hbclient.mjs`

`httpsig.ts` must stay byte-identical to `hbclient.mjs` (`toTabm`, `tabmToHttp`,
`hmacCommit`, `signatureBase`, `commit`). Any difference changes the signature
base, and the node answers `process_not_verified`. Check after editing either
side: from the repo root on Node 22.18+ (type stripping), compare the bases
for one definition and one key.

```bash
cat > /tmp/verify-httpsig.mjs <<'EOF'
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
const root = pathToFileURL(process.cwd() + '/').href;
const { commit } = await import(root + 'backend/native/hbclient.mjs');
const { prepare } = await import(root + 'packages/rune-ao/src/spawn/httpsig.ts');
const jwk = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'jwk' });
const msg = { device: 'process@1.0', type: 'Process', 'scheduler-device': 'scheduler@1.0',
  'execution-device': 'lua@5.3a', 'scheduler-location': 'x'.repeat(43),
  authority: ['a'.repeat(43), 'x'.repeat(43)], 'random-seed': '1',
  module: { 'content-type': 'application/lua', body: 'return 1' }, 'dao-name': 'TEST-x' };
const a = Buffer.from(prepare(msg, jwk.n).base);
const b = Buffer.from(commit(msg, jwk).signatureBase);
console.log(a.equals(b) ? 'identical' : 'DIFFERENT');
EOF
node /tmp/verify-httpsig.mjs
```

The live check is a spawn: the node accepts it, and the ID it reports equals
`idOf(signature)`.

## Node grinder (`node.mjs`)

`node.mjs` exports a Node `spawnVanity` (and `throwawayKey()`) built on this
`httpsig.ts`, so a process spawned from a script is encoded the same way as one
spawned from the browser. Paralith's `deploy-dao.mjs` spawns its DAO with it
(prefix `yap`, throwaway key, deployer as `Dao-Admin`); Rugless's
`scripts/hb.mjs` wraps it with `win` as the default prefix. It differs from the
browser version as follows:

| | Browser (`spawn.ts`) | Node (`hb.mjs`) |
|---|---|---|
| Threads | Web Workers, `vanity.worker.ts` | `worker_threads`, `grind-worker.mjs`, `min(16, availableParallelism())` |
| Signing | WebCrypto | `node:crypto` (`RSA_PKCS1_PSS_PADDING`, salt 64) |
| Key | always a fresh throwaway | caller passes `jwk` (a throwaway for a launch token) |
| `prefix` | required | required; empty means sign once, no grinding |
| Scheduler | always read from the node | optional `scheduler` |
| POST | `/~scheduler@1.0/schedule`, then `/schedule` on 404 | `/~scheduler@1.0/schedule` only |
| Encoding | httpsig | httpsig; ANS-104 when given `metadata` (below) |

### ANS-104 in a deploy (`metadata`)

An httpsig id is never an Arweave id, so an explorer (Lunar) cannot open it.
Given `metadata` (`deployMetadata()`, a deploy's choice), `spawnVanity` signs
the definition as ANS-104 instead (`backend/native/hbclient.mjs` `signSpawn`),
adds `data-protocol`, `variant`, `scheduler` and `app-name` (`appName`), grinds
by re-signing the ROOT item's deep hash (RSA-PSS, SHA-256, salt 32,
`grind-worker.mjs` `scheme: 'ans104'`), publishes the module and spawn items
to Arweave, then schedules the same bytes. `metadata.payer` (a JWK) pays for a
throwaway signer's upload through Turbo credit sharing.

- The key must be 4096-bit: `throwawayKey({ ans104: true })`. It grinds about
  6.5x slower than 2048-bit (156 vs 1,022 signatures/s per thread, Node):
  `yap` (any case) ~15-90 s, `win` exact ~2-5 min on 16 threads.
- The node serves the code at `/<pid>/module/data`, not `module/body`.
  Verifiers read `body`, then `data`, as the Lua device does.
