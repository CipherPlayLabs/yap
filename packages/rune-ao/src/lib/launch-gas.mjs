/**
 * Gas for a launch's throwaway spawn key (Yap DAOs, Rugless tokens).
 *
 * A launch spawns its processes with a one-off key. Under `gas-ledger@1.0` in
 * `enforce`, that key pays for each spawn (class `spawn`) and, as the owner of
 * what it spawned, for every outbox message those processes send (class
 * `write`, times the target's multiplier). It holds nothing, so before it signs
 * anything the user's wallet deposits for it: ONE PUSD Transfer to the desk
 * naming the key in `X-Gas-For`.
 *
 * Off, shadow, or no desk: nothing to pay, no deposit.
 *
 * Transport-free like gas.mjs: the deposit itself is the caller's
 * `depositGas`. Amounts are BigInt base units.
 */
import { GAS_BASIS_POINTS, gasInt, gasMinShare, readGasAccount, readGasPrices } from './gas.mjs';

const ADDRESS = /^[A-Za-z0-9_-]{43}$/;
const big = (value) => {
  const n = gasInt(value);
  return n === null || n < 0 ? null : BigInt(n);
};
const ceilDiv = (a, b) => (a + b - 1n) / b;

/** One request of `kind` to `process` in PUSD units: ceil(class x multiplier / 10,000). A class the table does not price is 0. */
function classPrice(prices, kind, process) {
  const base = big(prices?.classes?.[kind]) ?? 0n;
  const bp = big(process ? prices?.processes?.[process] : null) ?? BigInt(GAS_BASIS_POINTS);
  return ceilDiv(base * bp, BigInt(GAS_BASIS_POINTS));
}

/**
 * What a launch's key must be credited, in the node's first `pay-order` token:
 * `spawns` spawns plus one write per entry of `writes` (the target of every
 * outbox message the launch's processes send during the flow; null for a
 * wallet or a process with no multiplier), converted at the token's rate,
 * and at least the table's `min-share`. `amount` is 0n when it is all free.
 * null when the table names no usable token.
 */
export function launchGasCost(prices, { spawns = 0, writes = [] } = {}) {
  const token = Array.isArray(prices?.['pay-order']) ? prices['pay-order'][0] : null;
  const info = token ? prices?.tokens?.[token] : null;
  if (!ADDRESS.test(String(token ?? '')) || !info) return null;
  if (!Number.isSafeInteger(spawns) || spawns < 0) throw new Error('spawns must be a whole number');
  let pusd = classPrice(prices, 'spawn', null) * BigInt(spawns);
  for (const target of writes) pusd += classPrice(prices, 'write', target);
  const rate = Array.isArray(info.rate) && info.rate.length === 2 ? info.rate.map(big) : [1n, 1n];
  const [num, den] = rate[0] && rate[1] ? rate : [1n, 1n];
  const units = ceilDiv(pusd * num, den);
  const minShare = BigInt(gasMinShare(prices, token) ?? '1');
  const amount = units === 0n ? 0n : (units < minShare ? minShare : units);
  return {
    token, amount, pusd, minShare,
    symbol: typeof info.symbol === 'string' ? info.symbol : 'PUSD',
    decimals: gasInt(info.decimals) ?? 6,
  };
}

/**
 * The deposit a launch needs before `payer` (its throwaway key) signs
 * anything on `node`, or null when the node does not enforce gas for it
 * (mode off or shadow, no table, no desk) or the flow is free.
 * `{ node, payer, desk, prices, token, amount, pusd, minShare, symbol, decimals }`.
 */
export async function planLaunchGas({ node, payer, spawns = 0, writes = [], fetch: fetchImpl } = {}) {
  const options = fetchImpl ? { fetch: fetchImpl } : {};
  const [account, prices] = await Promise.all([readGasAccount(node, payer, options), readGasPrices(node, options)]);
  if (account?.mode !== 'enforce' || !prices || !ADDRESS.test(String(prices.desk ?? ''))) return null;
  const cost = launchGasCost(prices, { spawns, writes });
  if (!cost || cost.amount === 0n) return null;
  return { node, payer, desk: prices.desk, prices, ...cost };
}

/**
 * Wait until the node's ledger shows `plan.payer` holding `plan.amount` of
 * `plan.token` (the device reads the desk every two seconds). Throws after
 * `timeoutMs`: the deposit is on its way, but nothing is signed against it.
 */
export async function awaitLaunchGas(plan, { fetch: fetchImpl, timeoutMs = 60_000, intervalMs = 2_000 } = {}) {
  const options = fetchImpl ? { fetch: fetchImpl } : {};
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const account = await readGasAccount(plan.node, plan.payer, options);
    const balance = big(account?.balances?.[plan.token]?.balance) ?? 0n;
    if (account?.mode !== 'enforce' || balance >= plan.amount) return balance;
    if (Date.now() >= deadline) throw new Error('Gas deposit not credited yet');
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
