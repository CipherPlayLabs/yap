/**
 * `@runerealm/ao/browser`: one instance of the SDK's HyperBEAM transport
 * (packages/sdk/src/transport/hyperbeam.ts), configured from VITE_* env and
 * the connected wallet. Callers here (createAoClient) pass an explicit node and
 * process on every call, so the defaults below only matter to a caller that
 * does not.
 */
import { createHyperbeamTransport } from '../../../sdk/src/transport/hyperbeam';
import { activeAddress, getWallet } from './wallet';
import { mountStaleMark } from './stale-mark';

export * from '../../../sdk/src/transport/hyperbeam';
export {
  getWallet, type ArweaveWallet, activeAddress, connectWallet, disconnectWallet,
  PERMISSIONS, restoreWallet,
} from './wallet';

const env: Record<string, any> = (import.meta as any).env ?? {};

export const transport = createHyperbeamTransport({
  graph: {
    node: env.VITE_HB_NODE || 'https://hyperbeam.tylerw.ai',
    owner: env.VITE_GAME_OWNER || 'DA9qhP25ZPz6MHIhO-7aNHDN3LsTAL7yCKYIkqr13Z8',
    huntNode: env.VITE_HUNT_NODE || 'https://hyperbeam.tylerw.ai',
    processes: {
      game: env.VITE_GAME_PROCESS || 'JMXV9lRFm1HRb7xJBMBwSFUQw3D-o4QdUCOmhePJZNs',
      hunt: env.VITE_HUNT_PROCESS || 'nlhEZOkBY0HliMIwUw0Kh3tlIqF7jZmIj9YtFSmvsEE',
    },
  },
  signer: getWallet,
  activeAddress,
  env,
});

export const {
  setTransportTimeouts,
  HB_NODE,
  HB_NODES,
  GAME_PROCESS,
  SHARDS,
  gameProcessFor,
  HUNT_PROCESS,
  HUNT_NODE,
  RANKING_PROCESS,
  RANKING_NODE,
  GAME_OWNER,
  setPidRoles,
  setReadObserver,
  setLiveReads,
  watchProcess,
  setHoldReads,
  readsStaleSince,
  onReadsStale,
  readScheduledSlot,
  readState,
  readJSON,
  setScheduleGate,
  setTransportObserver,
  withWritePhase,
  sendMessage,
  setConfirmBackoff,
  pushSlot,
  pendingDeliveries,
  deliverSlot,
  resetReadObservations,
  readSlot,
  setComposedWrites,
  composedWritesEnabled,
  send,
} = transport;

// A page reads a process's keys only when its head moves (`watchProcess`,
// packages/sdk/src/transport/hyperbeam.ts). Browsers only: scripts and the
// swarm that share this transport read as before.
if (typeof window !== 'undefined') transport.setLiveReads({});
// And one bad poll never replaces a good value on screen (`setHoldReads`).
if (typeof window !== 'undefined') {
  transport.setHoldReads(true);
  mountStaleMark(transport);
}
