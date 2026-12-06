export const SHARD_BUCKETS: 64;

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

export function shardBucket(address: string): number | null;
export function evenShardBuckets(ids: string[]): string[];
export function shardMap(processes?: ShardProcesses): ShardMap;
export function shardOf(map: ShardMap | null | undefined, address: string): string;
export function processFor(map: ShardMap | null | undefined, address: string): string;
export function shardIdOf(map: ShardMap | null | undefined, pid: string): string;
export function wrongShard(reply: unknown): string;
export function routed<T>(map: ShardMap, address: string, attempt: (pid: string) => Promise<T>): Promise<T>;
export interface ShardTarget { shard: string; process: string }
export interface ShardResult<T> extends ShardTarget { value?: T; error?: string }
export function gameTargets(map: ShardMap | null | undefined): ShardTarget[];
export function splitByShard(map: ShardMap, addresses: string[]): Record<string, string[]>;
export function shardQuota(map: ShardMap, limit: number): number;
export function fanOut<T>(map: ShardMap, attempt: (target: ShardTarget) => Promise<T>): Promise<ShardResult<T>[]>;
