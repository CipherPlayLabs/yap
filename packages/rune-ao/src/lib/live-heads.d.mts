export type LiveHeadsOptions = {
  /** The process's computed head (`now/at-slot`), null when it has none; throws on a failed read. */
  readHead: (node: string, pid: string) => Promise<number | null>;
  /** The pace of a process that is read but not watched; a watched one runs at its fastest watcher's. */
  everyMs?: number;
  /** How long a process read by nobody stays live. */
  idleMs?: number;
  maxBackoffMs?: number;
  /** How far past its cadence a head is still trusted. */
  graceMs?: number;
  /** Moves in a row after which a process is busy and its watchers run every tick without asking. */
  busyProbes?: number;
  /** How many ticks a busy process goes unasked before it is asked again. */
  blindTicks?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
  doc?: { hidden: boolean; addEventListener?: Function; removeEventListener?: Function } | null;
};

export type LiveHeads = {
  watch(node: string, pid: string, onChange: (slot: number) => void, options?: { everyMs?: number }): () => void;
  touch(node: string, pid: string): void;
  fresh(node: string, pid: string): number | null;
  floor(node: string, pid: string, slot: number): void;
  peek(node: string, pid: string): { slot: number | null; floor: number; failures: number; watchers: number; everyMs: number; blind: number } | null;
  stop(): void;
};

export function createLiveHeads(options: LiveHeadsOptions): LiveHeads;

export function watchAll(
  watch: (pid: string, onChange: (slot: number) => void, options?: { node?: string; everyMs?: number }) => () => void,
  pids: Array<string | null | undefined>,
  run: () => unknown,
  options?: { node?: string; everyMs?: number; debounceMs?: number },
): () => void;
