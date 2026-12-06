/**
 * One process on one node, over a HyperBEAM transport: every read and send is
 * bound to explicit endpoints. Moved here from packages/rune-ao/src/client.ts
 * (`createAoClient`), which now binds it to the app's own transport.
 */
import { readExecutionAt } from '../../../rune-ao/src/lib/execution-read.mjs';
import type { ExecutionRead } from '../helper-types.js';
import type { HyperbeamTransport, SendOptions, Tag } from './hyperbeam.js';

export type AoClientConfiguration = { node: string; process: string };

const PROCESS_ID = /^[A-Za-z0-9_-]{43}$/;

export function aoClient(hb: HyperbeamTransport, { node, process }: AoClientConfiguration) {
  const normalizedNode = node.replace(/\/+$/, '');
  if (!/^https?:\/\//.test(normalizedNode)) throw new Error('AO node must be an HTTP(S) URL.');
  if (!PROCESS_ID.test(process)) throw new Error('AO process must be a 43-character id.');

  return {
    node: normalizedNode,
    process,
    readState: (key: string, options: { signal?: AbortSignal } = {}) =>
      hb.readState(key, { ...options, node: normalizedNode, process }),
    readJSON: <T>(key: string, options: { signal?: AbortSignal } = {}) =>
      hb.readJSON<T>(key, { ...options, node: normalizedNode, process }),
    executionAt: (timestamp: number, options: { signal?: AbortSignal } = {}): Promise<ExecutionRead | null> =>
      readExecutionAt({ ...options, node: normalizedNode, process, timestamp }),
    send: <T>(tags: Tag[], options: Omit<SendOptions<T>, 'node' | 'process'> = {}) =>
      hb.send<T>(tags, { ...options, node: normalizedNode, process }),
    /**
     * Deliver a computed slot's outbox again. Only for a slot whose receivers
     * drop duplicates -- a second push re-sends everything the slot emitted.
     */
    push: (slot: number) => hb.pushSlot(slot, { node: normalizedNode, process }),
  };
}

export type AoBrowserClient = ReturnType<typeof aoClient>;
