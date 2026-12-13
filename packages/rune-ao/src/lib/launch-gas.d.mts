import type { GasPrices } from './gas.mjs';

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** What a launch's throwaway key signs: its spawns, and the target of each outbox message its processes send (null: no multiplier). */
export type LaunchFlow = { spawns?: number; writes?: Array<string | null> };

export type LaunchGasCost = {
  /** The node's first pay-order token, which the deposit is paid in. */
  token: string;
  /** Base units of `token` to credit the key: the cost, at least `minShare`; 0n when free. */
  amount: bigint;
  /** The cost in PUSD units, before the token rate and the min-share floor. */
  pusd: bigint;
  minShare: bigint;
  symbol: string;
  decimals: number;
};

export type LaunchGasPlan = LaunchGasCost & { node: string; payer: string; desk: string; prices: GasPrices };

export function launchGasCost(prices: GasPrices | null | undefined, flow?: LaunchFlow): LaunchGasCost | null;
export function planLaunchGas(args: LaunchFlow & { node: string; payer: string; fetch?: FetchLike }): Promise<LaunchGasPlan | null>;
export function awaitLaunchGas(
  plan: LaunchGasPlan,
  options?: { fetch?: FetchLike; timeoutMs?: number; intervalMs?: number },
): Promise<bigint>;
