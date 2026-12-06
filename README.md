# Yap

A staked DAO anyone can spawn for any AO token: holders stake, propose and
vote. A proposal can carry an action (one message, sent when it passes).
Standard `stake-dao/1`, specified in [docs/DAO.md](docs/DAO.md). Site: `yapdao.com`.

More detail: [docs/README.md](docs/README.md).

```bash
npm ci
npm run dev    # http://localhost:5175/?node=<url>&dao=<process id>
npm test       # site libs, the launchpad Lua suite offline, production build
```

**New DAO** spawns a DAO straight from the browser: a throwaway key grinds an id
starting with `yap` (Web Workers, seconds); no wallet is admin, and the token must
publish sequenced transfers. The module carries one `-- nonce:` line, and the
wallet then sends the launchpad `Register`. `npm run bundle` regenerates the
module from `contracts/`.

## Layout

| Path | What |
|---|---|
| `src/` | the Yap site (React, Vite, Tailwind) |
| `contracts/` | `dao.lua` (stake-dao/1), `chat.lua`, `yap.lua` (launchpad), their tests, and the shared Lua they are bundled with |
| `scripts/` | `bundles.mjs` (the exact Lua each process runs), `bundle-dao.mjs`, `test-lua.mjs`, `run-dao-test.sh` |
| `packages/orderbook/packages/dao-ui` | the embeddable DAO page (`@runerealm/orderbook/dao-ui`) |
| `packages/orderbook/packages/client` | the DAO client (`@runerealm/orderbook/client`) |
| `packages/orderbook/packages/wallet-ui` | wallet connect UI |
| `packages/rune-ao`, `packages/sdk`, `packages/hypertoken`, `packages/analytics` | the slices of the HyperBEAM client, SDK and analytics the above use |
| `vendor/AOS.wasm` | the aos Lua VM the offline launchpad suite runs on |

Yap owns `src/`, `scripts/`, `contracts/chat.lua` and `contracts/yap.lua` (+ test).
Everything else under `contracts/`, `packages/` and `vendor/`, plus
`src/deployment.json`, is a verbatim copy of Paralith's monorepo, where this repo
is the `products/yap` submodule; `backend/native/yap/sync.mjs` there keeps the
copies current. Change those files in the monorepo, not here.

## Tests

```bash
npm test                                   # everything below except the live suites
node scripts/test-lua.mjs --53b            # launchpad suite offline, lua-patch bundle
node scripts/test-lua.mjs --node <url>     # launchpad suite on a live ~lua@5.3a node
bash scripts/run-dao-test.sh <node-url>    # DAO + chat suite on a live ~lua@5.3a node
```

The live suites are free and unsigned.

## The launchpad (`contracts/yap.lua`)

The on-chain directory: every registered DAO and the featured list. `Register
Dao=<id>` lists a DAO only when its spawn message (read with `ao.resolve`) runs
the reference's code plus one nonce line, on this scheduler, with keys and
rules `dao.lua` accepts; the listing's name and token come from that spawn.
Owners are the deploying wallet and the Yap DAO (`gov.lua`): `Admin.Feature`,
`Admin.Unfeature`, `Admin.Delist` (permanent: a delisted id never registers
again). Every wallet message counts once, within 15 minutes of its `Signed-At`,
as in the DAO (`docs/DAO.md`). Published: `yapinfo`, `daos-0..15` and
`yapdelisted`.
The live ids are in `src/deployment.json`, which the site reads.

## Scope

- **Owns** the `stake-dao/1` contract, the launchpad, the DAO client and this unbranded UI.
- **Does not own** a token, a market or a deployment graph. A DAO is pointed at
  by `?node=&dao=`, never wired into anyone's graph.

Any process a DAO governs makes the DAO its admin and accepts admin actions only
when `from-process` on a scheduler-signed push is the DAO id. Proposals then
carry the action (`Exec-Process`, `Exec-Tags`).

## Embedding the DAO UI

Yap's DAO page (stake, rules, admin, proposals, propose with an action,
proposal page, chat) is one module that Yap itself renders:
`@runerealm/orderbook/dao-ui`. A host brings the wallet, how an action is
reported, and a theme; never a fork.

```tsx
import { DaoPage, type Run } from '@runerealm/orderbook/dao-ui';
import '@runerealm/orderbook/dao-ui/theme.css'; // default palette + scoped reset

const run: Run = async (label, action, done) => {
  try { await action(); toast(done); return true; } catch (e) { toast(String(e)); return false; }
};

<DaoPage node={NODE} process={DAO_ID} account={address} run={run}
         onConnect={openWalletPicker} theme={{ className: 'my-dao' }} />
```

```css
.my-dao { --yap-primary: rgb(150 122 255); --yap-radius: 3px; --yap-font-sans: 'Inter'; }
.my-dao .yap-card { clip-path: polygon(0 0, 100% 0, 100% 100%, 0 100%); }
```

- **Theme**: `--yap-*` variables (any colour syntax; full list in `theme.css`)
  set under `theme.className`, plus hook classes `yap-card`, `yap-btn`
  (`data-variant`), `yap-badge`, `yap-input`, `yap-tabs`, `yap-dialog`.
  Dialogs and tooltips portal into a copy of the scope, so they keep the theme.
- **Props**: `node`, `process`, `account`, `run` (resolve `true` on success; the
  page refreshes and tracks busy itself), optional `theme`, `onConnect`,
  `onSnapshot`, `actions` (extra header controls). `?p=<id>` opens a proposal.
- **Tailwind**: the module ships Tailwind classes. A Tailwind host adds
  `presets: [preset]` from `@runerealm/orderbook/dao-ui/tailwind-preset` and the
  package's `src/**/*.{ts,tsx}` to `content` (as `tailwind.config.js` here does).
  A host without Tailwind runs it as a PostCSS plugin for the module only, with
  `corePlugins: { preflight: false }` and `important: '.yap-dao'`, over a CSS
  file holding `@tailwind base; @tailwind utilities;`.
- Vite hosts set `resolve.dedupe: ['react', 'react-dom']`.

## Chat (`contracts/chat.lua`)

A Lua library, not a process. Every DAO embeds it (bundled into `dao.lua`).
A DAO's rooms are `<dao>` and `<dao>:p<id>`, published together in one `chat` key.
Any signed wallet can post (280 bytes, one line per 3 s), reply to a kept line,
and react (up, down, fire, laugh, eyes). The host's admin can remove a line.
Rooms keep their last 50 lines. See docs/DAO.md.

Holding is not checked by the contract. The client reads the author's balance
from the token's published `balances` and shows a badge or filters to holders.
That costs no slot and no hop. Tokens sitting in a pair or LP don't count.
