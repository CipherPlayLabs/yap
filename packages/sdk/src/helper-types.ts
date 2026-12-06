/**
 * Types of the shared .mjs helpers (packages/rune-ao/src/lib), restated once
 * so the published declarations stand alone: the declaration bundler cannot
 * follow a type out of an .mjs. test/types.ts asserts each is identical to the
 * helper's own .d.mts, so a change there fails the typecheck here.
 */
export interface TransportTimeouts {
  publishedReadMs: number;
  computeReadMs: number;
  replyMs: number;
  replyRecoveryMs: number;
  deliveryMs: number;
}
export interface ShardProcesses {
  game?: string;
  shards?: Record<string, string>;
  shardBuckets?: string[];
  market?: string;
  lobby?: string;
}
export interface ShardMap {
  game: string;
  sharded: boolean;
  shards: Record<string, string>;
  buckets: string[];
  pids: string[];
  market: string;
  lobby: string;
}
export interface ShardTarget { shard: string; process: string }
export interface ShardResult<T> extends ShardTarget { value?: T; error?: string }
export interface PeerImbalanceRow {
  shards: [string, string]; asset: string; inFlight: number; frozen: number; unexplained: number;
}
export interface RuneSupplyCheck {
  totalSupply: number; accounted: number; difference: number;
  shares: Record<string, number>; observe: Record<string, number>;
}
export interface ExecutionRead {
  slot: number; timestamp: number; reply: unknown; message: Record<string, unknown> | null;
}
