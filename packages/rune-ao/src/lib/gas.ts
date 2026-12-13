/**
 * Gas helpers bound to this package's browser transport (`hyperbeam.ts`).
 *
 * The rules live in `gas.mjs`, shared with the game UI, the Node clients, the
 * swarm and the MCP. This file only supplies the default `send`: a deposit is a
 * PUSD `Transfer` whose `Credit-Notice` must reach the desk, so its outbox is
 * required; a grant or revoke goes to the desk itself.
 *
 * `gasDeskFor` reads the graph registered with `setGasGraph` (the host app's
 * graph.json); with none registered every node reads as having no gas.
 */
import { send, type Tag } from './hyperbeam';
import {
  depositGas as depositWith, grantGas as grantWith, revokeGas as revokeWith, readGasPrices as readPrices,
  type GasPrices, type GasSend,
} from './gas.mjs';
import { awaitLaunchGas, type LaunchGasPlan } from './launch-gas.mjs';

export {
  GAS_BASIS_POINTS, GAS_DEVICE, GAS_MAX_FOR, GAS_MAX_TAG_BYTES, GasRequiredError,
  actionsLeft, gasActions, gasAmount, gasDeskFor, gasDepositTags, gasDesksOf, gasMinShare, gasGrantTags, gasInt,
  gasRequiredFrom, gasRevokeTags, inToken, isGasRefusal, isGasRequired, parseGasRequired,
  GAS_LIMIT_MARGIN, GAS_LIMIT_READ_MS, gasLimit, prepareGasLimit, readGasEstimate, addGasLimit, gasLimitWallet,
  readGasAccount, readGasPool, readGasPrices, setGasGraph, splitGas, writePrice,
} from './gas.mjs';
export type {
  GasAccount, GasActions, GasDesk, GasEstimate, GasGrantReceived, GasPool, GasPrices, GasSend, GasTokenBalance,
} from './gas.mjs';

type Amount = number | bigint | string;

const transfer: GasSend = ({ process, node, tags }: { process: string; node: string; tags: Tag[] }) =>
  send(tags, { process, node, requiredOutbox: true });
const toDesk: GasSend = ({ process, node, tags }: { process: string; node: string; tags: Tag[] }) =>
  send(tags, { process, node });

/** PUSD `Transfer` to the desk on `node`, for the signer, `forWallets`, or the pool. */
export function depositGas<R = unknown>(args: {
  node: string; amount: Amount; forWallets?: string[] | null; amounts?: Amount[] | null; pool?: boolean;
  desk?: string | null; token?: string | null; prices?: GasPrices | null; graph?: unknown; send?: GasSend<R>;
}): Promise<R> {
  return depositWith<R>({ ...args, send: args.send ?? (transfer as GasSend<R>) });
}

/** Let `grantee` spend up to `limit` (base units) of the signer's gas on `node`. */
export function grantGas<R = unknown>(args: {
  node: string; grantee: string; limit: Amount; expires?: Amount | null; token?: string | null;
  desk?: string | null; graph?: unknown; send?: GasSend<R>;
}): Promise<R> {
  return grantWith<R>({ ...args, send: args.send ?? (toDesk as GasSend<R>) });
}

/** Withdraw a grant. */
export function revokeGas<R = unknown>(args: {
  node: string; grantee: string; desk?: string | null; graph?: unknown; send?: GasSend<R>;
}): Promise<R> {
  return revokeWith<R>({ ...args, send: args.send ?? (toDesk as GasSend<R>) });
}

// A launch's throwaway spawn key (launch-gas.mjs) -------------------------------

export { awaitLaunchGas, launchGasCost, planLaunchGas } from './launch-gas.mjs';
export type { LaunchFlow, LaunchGasCost, LaunchGasPlan } from './launch-gas.mjs';

/** As `depositGas`, to the desk `node` itself reports: for a site without a graph (Yap, Rugless). */
export async function depositGasOnNode(node: string, amount: Amount, forWallets?: string[] | null) {
  const prices = await readPrices(node);
  return depositGas({ node, amount, forWallets, desk: prices?.desk ?? null, prices });
}

/** The connected wallet cannot cover a launch's gas deposit. */
export class LaunchGasFundsError extends Error {
  readonly plan: LaunchGasPlan;
  constructor(plan: LaunchGasPlan, detail: string) {
    super(`Not enough ${plan.symbol} for gas (${detail})`);
    this.name = 'LaunchGasFundsError';
    this.plan = plan;
  }
}

/**
 * Credit a launch's throwaway key from the connected wallet -- one deposit,
 * naming only that key -- and wait until the node shows it. Throws
 * `LaunchGasFundsError` when the wallet's transfer is refused for balance.
 */
export async function fundLaunchGas(plan: LaunchGasPlan): Promise<void> {
  const reply = await depositGas<{ error?: unknown } | null>({
    node: plan.node, amount: plan.amount, forWallets: [plan.payer], desk: plan.desk, prices: plan.prices,
  });
  const error = reply && typeof reply === 'object' && reply.error ? String(reply.error) : '';
  if (error) throw /insufficient|not enough|balance/i.test(error) ? new LaunchGasFundsError(plan, error) : new Error(error);
  await awaitLaunchGas(plan);
}
