/**
 * @runerealm/orderbook/wallet-ui -- the public wallet kit (@paralith/wallet-kit)
 * with what is Paralith's own on top: our analytics on every kit, and the
 * hint domains our subdomains share. Rewards is an extension of the kit
 * (`./rewards`); gas is the kit's own.
 *
 *   const kit = useWalletKit({ app, chains, sources, storageKey, hintDomains });
 *   <WalletKit kit={kit}> ... <WalletButton /> ... </WalletKit>
 *
 * Import `@runerealm/orderbook/wallet-ui.css` once per site.
 */
import { createElement } from 'react';
import {
  useWalletKit as useKit, WalletKitProvider as KitProvider,
  type GasConfig, type WalletAnalytics, type WalletKitConfig,
} from '@paralith/wallet-kit';
import { identify, resetIdentity, track } from '@paralith/analytics';

export * from '@paralith/wallet-kit';

/** Every wallet kit on our sites reports to our analytics unless told otherwise. */
export const PARALITH_ANALYTICS: WalletAnalytics = { identify, reset: resetIdentity, track };

export function useWalletKit(config: WalletKitConfig) {
  return useKit({ analytics: PARALITH_ANALYTICS, ...config });
}

export function WalletKitProvider(props: WalletKitConfig & { gas?: GasConfig; children?: React.ReactNode }) {
  return createElement(KitProvider, { analytics: PARALITH_ANALYTICS, ...props });
}

/** The parent domain our subdomains share a last-used-wallet hint under; localhost so it can be tried in dev. */
export const PARALITH_HINT_DOMAINS: readonly string[] = ['paralithmarkets.com', 'localhost'];
