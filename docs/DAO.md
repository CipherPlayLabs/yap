# Staked DAO — `stake-dao/1`

Source: `contracts/dao.lua` · tests: `contracts/dao_test.lua` (`scripts/run-dao-test.sh`).

## What it is

A single Lua process that anyone can spawn on AO / HyperBEAM:

- holders **stake one token**, named at spawn, by transferring it to the process;
- stakers **propose** (posting a deposit) and **vote** Yes / No / NoWithVeto / Abstain;
- proposals **close themselves** when their period ends and publish a result;
- a **veto** sends the proposer's deposit to the slash recipient (burn by default);
- a proposal may carry one **action**, a message the DAO sends itself if it passes.

There is **no wallet admin**: the DAO is its own. Only a passed action addressed to the
DAO itself (`Action = Admin.SetRules`, the only verb a self-action may carry) changes the
rules, for proposals opened afterwards; a vote cannot set Voting-Period below 1 day,
Quorum-Bps below 500, Pass-Bps below 5000 or Unstake-Delay above 30 days, and the token never changes.

There is no prior DAO standard on AO. The only reference is the aos cookbook's
`voting` and `staking` blueprints. Those let one wallet vote any number of times, and
a vote keeps its weight after the stake is withdrawn. This standard closes both holes.

## Spawn: the rules are definition tags

These tags are read on the first slot. All amounts are atomic units, and all times are
milliseconds. `Dao-Token`, `Dao-Ticker` and `Dao-Denomination` are fixed forever;
everything else a passed self-action can change with `Admin.SetRules`.

| Tag | Range | Meaning |
|---|---|---|
| `Dao-Name` | 1–64 chars | display name |
| `Dao-Token` | 43-char pid | the **only** token accepted |
| `Dao-Ticker` | optional | display only |
| `Dao-Denomination` | 0–18, default 0 | display only |
| `Dao-Admin` | refused | the DAO is its own admin; a definition naming it does not configure |
| `Proposal-Threshold` | ≥ 0, default 0 | active stake needed to propose, on top of the deposit; never less than 1% of all active stake (`ProposalFloorBps`), so filling N open slots costs N% of the stake |
| `Proposal-Deposit` | ≥ 0, default 0 | taken from active stake while the proposal is open; returned unless vetoed |
| `Voting-Period` | 1 min – 365 d | how long a proposal stays open |
| `Quorum-Bps` | 0–10000 | required turnout, as a share of the stake active when the proposal opened |
| `Pass-Bps` | 0–9999 | Yes must be **strictly above** this share of Yes + No + NoWithVeto (5000 = simple majority) |
| `Veto-Bps` | 1–10000, default 3334 | NoWithVeto **strictly above** this share of all votes vetoes; 10000 disables veto |
| `Slash-Recipient` | address, default 43 zeros (burn) | where a vetoed deposit is sent, e.g. a treasury |
| `Unstake-Delay` | 0 – 365 d, default 14 d | cooldown between `Unstake` and payout |
| `Max-Active-Proposals` | 1–100 | proposals open at once |
| `Max-Proposals-Per-Proposer` | 1–100, default 1 | proposals one wallet can have open |

If the definition is invalid, `daoinfo.Problem` says why and every action except
`Info` is refused.

## Actions

| Action | Who | Tags | Effect |
|---|---|---|---|
| `Credit-Notice` | the token only | `Sender`, `Quantity`, `Reference` (`t<n>`) | stakes the tokens to `Sender`; a repeat of the same `Reference` does nothing (see Known limits) |
| `Unstake` | staker | `Quantity` (required; an empty or absent one is refused) | moves active stake to cooling; pays out at once if nothing holds it |
| `Withdraw` | staker | — | pays out cooling stake once its `releaseAt` has passed |
| `Propose` | staker ≥ `ProposalRequirement` | `Title` (≤120), `Body` or Data (≤4000), `Link` (≤200), optional `Exec-Process` + `Exec-Tags` (see Actions) | opens a proposal |
| `Vote` | staker | `Proposal`, `Side` = Yes / No / NoWithVeto / Abstain | one vote, final; its weight is the active stake the voter held before the proposal opened |
| `Cancel` | the proposer | `Proposal` | allowed only before anyone has voted; the proposal and its room are deleted, not kept as a result |
| `Finalize` | anyone | — | closes due proposals (every message also does this) |
| `Resend-Payout` | anyone, once the token is `TokenSequenced` | `Payout` | re-sends an unconfirmed payout with the **same** sequence |
| `Debit-Notice` | the token only | `X-Reference` | marks a payout as settled |
| `Admin.SetRules` | the DAO itself (a passed self-action) | any changeable rule tag | new rules for proposals opened afterwards, within the floors above |
| `Post` | wallet with active stake | `Room`, `Text` (≤280), `ReplyTo` (optional line id) | a chat line; one per wallet per 3 s |
| `React` | wallet with active stake | `Room`, `Line`, `Reaction` = up / down / fire / laugh / eyes | toggles the wallet's reaction; one per wallet per 3 s, at most 50 reactions a line |
| `Checkpoint` | the DAO's scheduler | — | forces a state checkpoint (a no-op if nothing changed since the last one) |
| `Info` | anyone | — | returns `daoinfo` |

Tag names and action names match regardless of case and separators (`-`, `_`).

**Every wallet message counts once.** A wallet-signed message carries `Signed-At`
(unix milliseconds; the SDK and `hbclient.mjs` add it). The DAO refuses one more than
15 minutes from the scheduler's time either way, and remembers the signature ids it has
honoured until that window closes, so the same bytes posted again are refused
("This signed message was already processed"), whatever the first one did. Process
pushes are their scheduler's word and are not checked.

A notice that claims to come from a process is believed only when this process's own
scheduler signed the delivery. Only a real RSA-PSS signature identifies a wallet; an
HMAC commitment identifies nobody.

## Voting rules

- **Lock, not snapshot.** Voting on a proposal, or opening one, locks the wallet's
  stake until that proposal ends. `Unstake` still works, but the stake pays out at
  `max(now + Unstake-Delay, lockedUntil)`. Cooling stake carries no vote weight.
  So a token can count on a proposal once, and cannot move to another wallet until
  every vote it cast has closed.
- Stake credited after a proposal opens does not vote on it. The staker row keeps it as
  `recent` (since `recentAt`); it counts on every proposal opened later, and becomes
  ordinary stake once every open proposal opened after it. Stake leaving active takes
  `recent` first, and a returned proposal deposit comes back as `recent`. Quorum is
  measured against the stake that was active when the proposal opened.
- **Result**, judged by the rules the proposal opened with:
  - `failed-quorum` if all votes together are below the quorum;
  - otherwise `vetoed` if NoWithVeto > ⌊all votes × Veto-Bps / 10000⌋ — the deposit is slashed;
  - otherwise `passed` if Yes > ⌊(Yes + No + NoWithVeto) × Pass-Bps / 10000⌋;
  - otherwise `rejected`.
  - A tie never passes. Every outcome but `vetoed` (and `cancelled`) returns the deposit to active stake.

## Executable proposals

A proposal may name one message to send if it passes:

- `Exec-Process`: the 43-char process id to send it to.
- `Exec-Tags`: a JSON object of tag name → string value. At most 16 tags, the whole
  text ≤ 2048 bytes. Names: a letter, then letters, digits, `-` or `_`, ≤ 64 chars,
  no two equal once case and separators are dropped. Values: non-empty strings ≤ 512
  bytes, no control characters. Numbers are refused (send `"25"`, not `25`).

Both or neither; a bad payload refuses the whole `Propose`.

**Reserved names** (compared without case or `-`/`_`), refused because they route
the message, name its sender, carry its signature or body, or are set by the node:
`target`, `from-process`, `from`, `owner`, `signature(s)`, `commitments`,
`committer`, `id`, `anchor`, `data`, `body`, `device`, `path`, `method`, `status`,
`scheduler`, `scheduler-location`, `process`, `priv`, `type`, `variant`,
`data-protocol`, `pushed-for`, `from-scheduler`, `hashpath`, `slot`, `timestamp`,
`block-height`, `content-type`, `content-digest`, `ao-types`, `ao-result`,
`codec-device`, `bundle`, `epoch`, `x-transfer-sequence`, `x-reference`, `cast`; and any name starting
`commitment` or `x-dao`. `Exec-Process` may not be the staked token: the DAO holds every stake
there, and an owner verb such as `Admin.SetMinter` would hand the vote custody of it. No token
is governed anyway (below); the staked token stays under its wallet owner.

**Execution.** In the slot that closes the proposal as `passed`, the DAO emits
`{ target = Exec-Process, <Exec-Tags>, X-Dao-Proposal = <id> }` through its outbox
(key `exec-<id>`) and records `executed`. That is the only time it is sent: a
repeated `Finalize` sends nothing, and `rejected`, `vetoed`, `failed-quorum` and
`cancelled` never send. There is no resend; a receiver that needs one makes its own
action idempotent. There is no extra delay after the vote: the voting period and the
veto are the review window, and a receiver that wants a timelock keeps its own.

`executed` records that the message was queued, not that its receiver accepted it;
the UI therefore labels it **Action queued**. Browser DAO commands and chat writes
request one outbox push even if their own handler is refused, because the sweep can
already have closed other proposals. An unconfirmed delivery reports the accepted
slot and must not be retried as a new command or blindly re-pushed.

**Receivers** must identify the DAO by the scheduler-signed push: `from-process`,
believed only when their own scheduler signed the delivery (`sourceProcess` in
`dao.lua` / `rugless.lua`). Never trust a tag for it, including `X-Dao-Proposal`,
which is for correlation only. Making a DAO the admin of a process means that process
accepts admin actions from `sourceProcess(msg) == <dao id>`.

## What a DAO governs: protocols, never tokens

A DAO governs **protocols**: the game and its shards and workers, ranking, the
companion market, the lobby, the hunt, the order-book venue, vaults and pairs,
and the Rugless launchpad. Each carries `backend/native/gov.lua`, so it has two
equal owners, the launch wallet and the DAO named by `Gov.Set-Dao`, until the
wallet sends `Gov.Renounce-Wallet`. A passed vote acts at once: `Gov.Approve-Code`
with a `Code-Root`, then anyone uploads the approved code with `Gov.Upgrade`.

- Any successful install spends a pending approval, so an approval never
  outlives the code it was given against.
- A part is at most 16 KiB, so a stranger's message costs about what any
  message costs to hash and refuse.
- Installed code lives in the VM heap, which a node restart keeps: the node
  restores the last VM snapshot and replays the slots after it, the install's
  own among them. Nothing is resent after a restart. Only a VM that lost its
  heap and was rebuilt from the spawn module runs the spawn code again; it
  comes back with the root it ran approved, not installed, and anyone resends
  the same parts. `UpgradeMigrate` must therefore be idempotent, and an upgrade
  never mutates existing state in place (a failed install puts back global
  bindings, not table contents).
- A lost lua@5.3b venue VM cannot read the owners it published, so it has none
  and its restore door refuses everyone.

**A token is never governed or upgraded.** Rune, Gold and the berries
(`rune.lua`), the faucet quote token (`quote.lua`), Rugless launch tokens and WIN
(`products/rugless/contracts/token.lua`) and PUSD carry no `gov.lua` and answer
no `Gov.*` verb. Their only owner is the wallet that spawned them, proven by its
own signature; a delivery from any process, a DAO's included, is never that
owner. A balance must not change because a vote changed the code that keeps it.

A token follows its protocol instead. When a governed game migrates
(`Migrate.To`, which its DAO may pass), the old game sends `Minter.Handoff
Successor=<new game>` to each token it mints, and the token accepts it from its
current minter only. A vault or pair migrating moves its holdings to its
successor with ordinary token transfers from its own balance. Neither needs the
token's owner. A sharded game (`MinterBuckets`) cannot hand off this way; its
tokens' wallet owner moves the mint with `Admin.SetMinter`.

PUSD is one process holding both the token and the bridge protocol (attestors,
fees, ledgers). Because the token must not be upgradeable, PUSD has no
governance at all for now. Governing the bridge protocol needs that protocol
split out of the token into its own process first.

## Published state

All of this is readable at `/<pid>~process@1.0/now/<key>`:

| Key | Contents |
|---|---|
| `daoinfo` | the rules and their version, admin, `ProposalFloorBps` and `ProposalRequirement` (active stake proposing needs now), total staked / cooling / deposited / slashed, staker count, proposal counts, pending payouts |
| `proposals` | open proposals (oldest first), then the last 50 closed ones (newest first; cancelled ones are deleted), each with the rules it is judged by and its `action` (`process`, `tags`, `executed`, `executedAt`) if any |
| `chat` | `{ dao: [lines], p<id>: [lines] }`, each line `{ id, a, m, at, r?, x? }`, last 50 per room; `x` is reaction counts (`{ fire: 3 }`), not who reacted |
| `stake-<address>` | `active`, `cooling`, `releaseAt`, `lockedUntil`, `recent` / `recentAt` when non-zero, and the wallet's votes on open proposals |
| `daocommit`, `daostate` | the checkpoint pair a cold VM restores from |

Amounts are decimal strings. Times and counts are integers.

**Chat.** Every DAO has one (`contracts/chat.lua`, embedded); only wallets
with active stake post or react. Who reacted is kept in state as the exact
`<wallet>|<reaction>`, never published. `Room` is
`<dao>` or `<dao>:p<id>` for a kept proposal; a proposal's room goes when the proposal
leaves the kept list, so rooms are bounded to 1 + Max-Active-Proposals + 50. All rooms
are ONE published key: every slot pays per published key, and bytes are the cheap side.

## Payouts

Every payout is debited first. It is then sent to the token as a `Transfer` that
carries `X-Reference` (the payout id) and `X-Transfer-Sequence` (a counter that only
goes up). The DAO never has more than 255 payouts unconfirmed, which keeps it inside
Rune's 256-sequence window. Tokens that do not use the sequence tag ignore it.

A payout can be resent only once the token has said, on a notice of its own, that it
pays a sequence once: an un-prefixed `Transfer-Protocol: sequenced-v1` tag on a
Credit- or Debit-Notice (a sender can forward only `X-` tags). `daoinfo.TokenSequenced`
shows it. From then on anyone may resend, so a payout nobody pushed cannot keep the
window shut. Before it, no resend is possible: an unsequenced token would pay it twice.

## Known limits

- A different token sent to the DAO is counted (`ignored`) and **not returned**.
- Replay protection keeps 256 Credit-Notice references in all. When there are more,
  the sender holding the most loses its lowest one, which becomes THAT sender's floor:
  any later reference of that sender at or below it is treated as a replay. One sender's
  deposits never move another's floor, so a stranger cannot push your late notice under
  it. A reference that is not `t<n>` is quarantined.
- A deposit the DAO cannot read (bad `Sender` or `Quantity`) is quarantined.
  Because there is no admin, nobody can recover it. Rune never sends such a deposit.
- There is no delegation and no vote changes. Both are deliberate for v1.
- An action is one message, sent once; nothing confirms the receiver acted on it.
- Chat is permanent: there is no removal verb; moderation is hiding in the UI.
- A DAO's token must publish `ProcessTransferProtocol = sequenced-v1` (Yap Create and `deploy-dao.mjs` check it): a resent payout is paid once only because the token dedupes its sequence. Tokens deployed before `Transfer-Protocol` was added to their notices never prove it, so their payouts cannot be resent.

## Interfaces

- **Client**: `DaoClient` in `packages/sdk/src/orderbook/dao.ts` (exported from `paralith-sdk`, and from `@runerealm/orderbook-client` on the app's transport). It reads published state and signs every action. `dao-model.ts` mirrors dao.lua's tally, so a screen shows where a vote is heading.
- **Default UI**: Yap (this repo's `src/`) accepts a DAO link or process ID. Settings remembers a node override; shared links retain `?node=<url>&dao=<process id>`. `npm run dev` (port 5175); `npm test` for its regression tests and production build.
- **Paralith UI**: Yap's DAO UI (`products/orderbook/packages/dao-ui`) reskinned by `products/orderbook/app/src/Dao.tsx` + `dao.css`, served at `dao.` or `/dao` (or `?surface=dao`), reads the DAO id from `graph.json`.
