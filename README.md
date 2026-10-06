# Yap

A staked DAO anyone can spawn for any AO token: holders stake, propose and
vote. Standard `stake-dao/1`, specified in [DAO.md](../../DAO.md).

Domain: `yapdao.com`. Repo: `CipherPlayLabs/yap` (split from here).

```bash
npm ci
npm run dev    # http://localhost:5175/?node=<url>&dao=<process id>
```

## Scope

- **Owns** the `stake-dao/1` contract, its client and this unbranded UI.
- **Does not own** a token, a market or a deployment graph. A DAO is pointed at
  by `?node=&dao=`, never wired into anyone's graph.

## Who uses it

| Consumer | How |
|---|---|
| Paralith (venue site) | imports the client, draws its own styled DAO page, deploys its own DAO for TEST-Rune. Yap is a dependency of Paralith, not part of it. |
| Rugless | a launched token can optionally spawn a Yap DAO; Rugless links to it by process id. Rugless never requires one. |

## Not yet moved here

The contract and client still live where Paralith uses them; they move in
before the split so this directory is the source of truth:

- `backend/native/dao.lua`, `dao_test.lua`, `run-dao-test.sh` -> `contracts/`
- `products/orderbook/packages/client/src/dao.ts`, `dao-model.ts` -> `packages/client/`
  (Paralith then imports `@yap/client` instead of `@runerealm/orderbook/client`)
