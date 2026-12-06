/**
 * AO wallets: Wander (any ArConnect-compatible extension), PermawebOS, and a
 * key kept in this browser.
 *
 * The SDK's wallet module is passed IN rather than imported, because it holds
 * the one signer the site's transport uses: the adapters must drive the very
 * module instance the app signs with, whichever path the app reached it by.
 */
import { AO_WALLET_LOGO } from '../logos';
import type { AfterConnect, WalletAdapter, WalletSource } from '../types';

type ProviderId = 'injected' | 'permaweb' | 'local';
interface Connection { address: string; provider: ProviderId; providerName: string; created?: boolean }

/** The parts of `@paralith/sdk/wallet` (re-exported by `@runerealm/ao/wallet`) the adapters use. */
export interface AoWalletApi {
  walletAvailability(): Promise<{
    injected: { available: boolean; name: string };
    permaweb: { available: boolean; name: string };
    local: { available: boolean; address: string | null };
  }>;
  connectWallet(provider: ProviderId): Promise<Connection>;
  restoreWallet(): Promise<Connection | null>;
  disconnectWallet(): Promise<void>;
  followWallet(onChange: (connection: Connection | null) => void): () => void;
  onWalletArrival(onArrive: () => void): () => void;
  downloadLocalWallet?(): Promise<string>;
}

export interface AoOptions {
  /** Offer a key kept in this browser. Default true. */
  local?: boolean;
  /** What to call the browser key. */
  localName?: string;
}

const AO = 'ao';

export function aoSource(api: AoWalletApi, options: AoOptions = {}): WalletSource {
  const localName = options.localName ?? 'Browser key';
  let created = false;

  const adapter = (id: ProviderId, name: string, installed: boolean): WalletAdapter => ({
    chain: AO,
    id,
    name,
    icon: AO_WALLET_LOGO[id],
    installed,
    installUrl: id === 'injected' ? 'https://www.wander.app/download' : undefined,
    group: AO,
    restoreAlways: true,
    portable: id !== 'local',
    async connect(silent) {
      if (silent) {
        const connection = await api.restoreWallet();
        return connection && connection.provider === id ? [connection.address] : [];
      }
      const connection = await api.connectWallet(id);
      created = Boolean(connection.created);
      return [connection.address];
    },
    disconnect: () => api.disconnectWallet(),
    watch(onAccounts) {
      return api.followWallet((connection) => onAccounts(connection?.provider === id ? [connection.address] : []));
    },
    actions: id === 'local' && api.downloadLocalWallet
      ? () => [{ label: 'Download backup', run: () => api.downloadLocalWallet!() }]
      : undefined,
    afterConnect: id === 'local' && api.downloadLocalWallet
      ? (): AfterConnect | null => {
        if (!created) return null;
        created = false;
        return {
          title: `${localName} ready`,
          body: 'Save the backup. Clearing site data erases this key.',
          action: { label: 'Download backup', run: () => api.downloadLocalWallet!() },
        };
      }
      : undefined,
  });

  return {
    chain: AO,
    async adapters() {
      const a = await api.walletAvailability();
      const out = [adapter('injected', a.injected.available ? a.injected.name || 'Wander' : 'Wander', a.injected.available)];
      if (a.permaweb.available) out.push(adapter('permaweb', a.permaweb.name || 'PermawebOS', true));
      if (options.local !== false) out.push(adapter('local', localName, true));
      return out;
    },
    // Only a wallet that is not here yet: listening for one that is makes Wander call itself (browser.ts).
    subscribe: (onChange) => api.onWalletArrival(onChange),
  };
}
