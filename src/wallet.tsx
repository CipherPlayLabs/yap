/**
 * Yap's wallet: the shared Paralith wallet control with the AO wallets, in
 * Yap's name, mark and colours (the DAO UI's tokens, so light and dark follow),
 * with gas on the launchpad's node: a write refused for gas opens its dialog.
 *
 * yapdao.com is its own site, so no hint is shared with paralithmarkets.com:
 * a reload reconnects through the wallet's own memory of this origin.
 */
import type { ReactNode } from 'react';
import * as aoWallet from '@runerealm/ao/wallet';
import { depositGasOnNode } from '@runerealm/ao/gas';
import { aoSource, CHAINS, WalletKitProvider, type AppBrand, type GasConfig } from '@runerealm/orderbook/wallet-ui';
import '@runerealm/orderbook/wallet-ui.css';
import { Bubble } from '@/components/brand';
import { LAUNCHPAD } from '@/lib/directory';
import { PUSD_URL } from '@/lib/launchpad';

const BRAND: AppBrand = {
  name: 'Yap',
  logo: <Bubble className="h-10 w-10 -rotate-6" />,
  theme: {
    accent: 'var(--yap-primary)', accentText: 'var(--yap-primary-foreground)', surface: 'var(--yap-popover)',
    raised: 'var(--yap-muted)', text: 'var(--yap-popover-foreground)', muted: 'var(--yap-muted-foreground)',
    border: 'var(--yap-border)', good: 'var(--yap-yes)', bad: 'var(--yap-destructive)', radius: 'var(--yap-radius)',
  },
};
const CHAIN_LIST = [CHAINS.ao];
const SOURCES = [aoSource(aoWallet)];
const GAS: GasConfig | undefined = LAUNCHPAD
  ? { node: LAUNCHPAD.node, deposit: depositGasOnNode, fundUrl: PUSD_URL } : undefined;

export function YapWallet({ children }: { children: ReactNode }) {
  return (
    <WalletKitProvider app={BRAND} chains={CHAIN_LIST} sources={SOURCES} storageKey="yap:wallet-kit" gas={GAS}>
      {children}
    </WalletKitProvider>
  );
}
