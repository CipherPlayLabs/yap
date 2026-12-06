/**
 * Which game shard an account lives on, for every JS client (the app, the
 * swarm, the MCP server). One copy, pinned to the kernel's Lua by
 * backend/native/shard-bucket-copies.test.mjs on 10,000 addresses.
 *
 * The graph names the shards (graph.json `processes`, written by the deploy):
 *
 *   game          the one game; sharded, the shard that holds bucket 0
 *   shards        { "<shard id>": "<process id>" }, {} or absent unsharded
 *   shardBuckets  64 shard ids, index = bucket; absent: split evenly in
 *                 shard-id order (game-bundle.mjs `evenShardBuckets`)
 *   market        the companion market process, "" in-process
 *   lobby         the PvP lobby process, "" in-process
 *
 * A shard refuses a wallet that belongs elsewhere with
 * `{ error, shard, bucket }` (game.lua, before any handler runs), so a client
 * whose map is stale re-sends ONCE to the shard that refusal names.
 */

export const SHARD_BUCKETS = 64;

const SHARD_ID = /^[a-z0-9]{1,8}$/;
const PID = /^[A-Za-z0-9_-]{43}$/;
const encoder = new TextEncoder();

/**
 * game/kernel/shard.lua `shardBucket`, exactly: over the address's bytes,
 * h = (h * 31 + byte) % 2147483647, then h % 64. h stays below 2^31, so
 * h * 31 + 255 is far inside a double's exact integers.
 * @param {string} address
 * @returns {number | null}
 */
export function shardBucket(address) {
  if (typeof address !== 'string' || address === '') return null;
  let h = 0;
  for (const byte of encoder.encode(address)) h = (h * 31 + byte) % 2147483647;
  return h % SHARD_BUCKETS;
}

/** game-bundle.mjs `evenShardBuckets`: 64 ids, the buckets split in order. */
export function evenShardBuckets(ids) {
  return Array.from({ length: SHARD_BUCKETS },
    (_, bucket) => ids[Math.floor((bucket * ids.length) / SHARD_BUCKETS)]);
}

/**
 * The routing table from a graph's `processes`. Anything malformed in the
 * shard fields is an error rather than a quiet fallback: a wrong table sends
 * every write to a shard that refuses it.
 * @param {{ game?: string, shards?: Record<string,string>, shardBuckets?: string[],
 *   market?: string, lobby?: string }} processes
 */
export function shardMap(processes = {}) {
  const game = processes.game || '';
  const shards = { ...(processes.shards || {}) };
  const ids = Object.keys(shards).sort();
  const market = processes.market || '';
  const lobby = processes.lobby || '';
  if (ids.length === 0) {
    return { game, sharded: false, shards: {}, buckets: [], pids: game ? [game] : [], market, lobby };
  }
  for (const id of ids) {
    if (!SHARD_ID.test(id) || !PID.test(shards[id])) {
      throw new Error(`graph shard ${JSON.stringify(id)} is not <shard id>: <process id>`);
    }
  }
  const buckets = Array.isArray(processes.shardBuckets) && processes.shardBuckets.length
    ? [...processes.shardBuckets] : evenShardBuckets(ids);
  if (buckets.length !== SHARD_BUCKETS || !buckets.every((id) => shards[id])) {
    throw new Error(`graph shardBuckets must be ${SHARD_BUCKETS} ids from shards`);
  }
  return {
    game: game || shards[buckets[0]], sharded: true, shards, buckets,
    pids: ids.map((id) => shards[id]), market, lobby,
  };
}

/** The shard id an address belongs to; "" unsharded or for no address. */
export function shardOf(map, address) {
  if (!map?.sharded) return '';
  const bucket = shardBucket(address);
  return bucket === null ? '' : map.buckets[bucket];
}

/** The game process that serves `address`: its shard, or the one game. */
export function processFor(map, address) {
  const id = shardOf(map, address);
  return id ? map.shards[id] : map?.game || '';
}

/** The shard id a process id is, or "" (not a shard of this map). */
export function shardIdOf(map, pid) {
  for (const [id, shardPid] of Object.entries(map?.shards || {})) if (shardPid === pid) return id;
  return '';
}

/**
 * The shard a wrong-shard refusal names, or "". The refusal is the reply
 * data `{ error, shard, bucket }` and nothing else carries all three.
 */
export function wrongShard(reply) {
  if (!reply || typeof reply !== 'object') return '';
  const { error, shard, bucket } = reply;
  if (!error || typeof shard !== 'string' || !SHARD_ID.test(shard) || !Number.isInteger(bucket)) return '';
  return shard;
}

/**
 * Send to `address`'s shard and, if that shard says the account is another
 * shard's, once to the one it names. `attempt(pid)` returns the reply data.
 * A refusal ran no handler, so sending again cannot do anything twice.
 * @template T
 * @param {ReturnType<typeof shardMap>} map
 * @param {string} address
 * @param {(pid: string) => Promise<T>} attempt
 * @returns {Promise<T>}
 */
export async function routed(map, address, attempt) {
  const first = processFor(map, address);
  const reply = await attempt(first);
  const named = wrongShard(reply);
  const next = named && map?.shards?.[named];
  if (!next || next === first) return reply;
  return attempt(next);
}

/**
 * Every game process a game-wide owner verb goes to, in shard-id order: each
 * shard, or the one game (shard id ""). The client copy of shard-config.mjs
 * `gameProcesses`, which every deploy and admin script loops over.
 *
 * The rule an owner console follows, the same as the scripts: a verb that
 * names an account goes to that account's shard (`routed`); every other one
 * goes to every process here. An account list is split by shard
 * (`splitByShard`), and a whole-game number becomes each shard's quota of it
 * (`shardQuota`, the kernel's `K.quota`).
 * @param {ReturnType<typeof shardMap>} map
 * @returns {Array<{ shard: string, process: string }>}
 */
export function gameTargets(map) {
  if (!map?.sharded) return map?.game ? [{ shard: '', process: map.game }] : [];
  return Object.keys(map.shards).sort().map((shard) => ({ shard, process: map.shards[shard] }));
}

/** `addresses` by the process that holds each, every target present. */
export function splitByShard(map, addresses) {
  const out = Object.fromEntries(gameTargets(map).map((t) => [t.process, []]));
  for (const address of addresses) {
    const pid = processFor(map, address);
    if (out[pid]) out[pid].push(address);
  }
  return out;
}

/** game/kernel/shard.lua `quota`: a whole-game limit's share on each shard. */
export function shardQuota(map, limit) {
  return Math.floor(limit / Math.max(1, gameTargets(map).length));
}

/**
 * `attempt(target)` on every target at once. Never throws: each result is
 * `{ shard, process, value }` or `{ shard, process, error }`, so one shard
 * refusing is reported beside the ones that did not.
 * @template T
 * @param {ReturnType<typeof shardMap>} map
 * @param {(target: { shard: string, process: string }) => Promise<T>} attempt
 */
export async function fanOut(map, attempt) {
  return Promise.all(gameTargets(map).map(async (target) => {
    try {
      return { ...target, value: await attempt(target) };
    } catch (error) {
      return { ...target, error: error instanceof Error ? error.message : String(error) };
    }
  }));
}
