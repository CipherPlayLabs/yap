/**
 * @runerealm/orderbook/wallet-ui — the wallet control every Paralith site uses.
 *
 *   const kit = useWalletKit({ app, chains, sources, storageKey, hintDomains });
 *   <WalletKit kit={kit}> ... <WalletButton /> ... </WalletKit>
 *
 * Import './style.css' (`@runerealm/orderbook/wallet-ui.css`) once per site.
 */
export * from './types';
export { useWalletKit, type WalletKit as WalletKitController, type WalletKitConfig } from './controller';
export {
  ConnectModal, themeStyle, useOptionalWallet, useWallet, WalletButton, WalletIcon, WalletKit, WalletKitProvider,
  type WalletButtonProps,
} from './ui';
export { aoSource, type AoOptions, type AoWalletApi } from './adapters/ao';
export { ensureNetwork, evmProvider, evmSource, safeIcon, type Eip1193, type EvmNetwork } from './adapters/evm';
export {
  SOLANA_NETWORK, standardSource, SUI_NETWORK,
  type StandardAccount, type StandardNetwork, type StandardRegistry, type StandardWallet,
} from './adapters/standard';
export { AO_WALLET_LOGO, CHAIN_LOGO } from './logos';
export { classify, short } from './errors';
export { hintDomain, parseHints, serializeHints, HINT_COOKIE } from './hint';

import { CHAIN_LOGO } from './logos';
import type { ChainInfo } from './types';

/** The networks our sites use, with their marks. */
export const CHAINS = {
  ao: { id: 'ao', name: 'AO', icon: CHAIN_LOGO.ao },
  base: { id: 'base', name: 'Base', icon: CHAIN_LOGO.base },
  sepolia: { id: 'base', name: 'Base Sepolia', icon: CHAIN_LOGO.base },
  ethereum: { id: 'ethereum', name: 'Ethereum', icon: CHAIN_LOGO.ethereum },
  solana: { id: 'solana', name: 'Solana', icon: CHAIN_LOGO.solana },
  sui: { id: 'sui', name: 'Sui', icon: CHAIN_LOGO.sui },
} satisfies Record<string, ChainInfo>;

/** The parent domain our subdomains share a last-used-wallet hint under; localhost so it can be tried in dev. */
export const PARALITH_HINT_DOMAINS: readonly string[] = ['paralithmarkets.com', 'localhost'];
