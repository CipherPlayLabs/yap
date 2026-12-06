// The exact Lua every Yap process runs: the stake-dao/1 DAO (dao.lua with its
// chat) and the Yap launchpad (yap.lua behind gov.lua), each wrapped for the
// lua-patch@1.0 runtime by lua53b.lua.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONTRACTS = path.join(HERE, '..', 'contracts');
const read = (name) => fs.readFileSync(path.join(CONTRACTS, name), 'utf8');

export function luaValue(value) {
  if (value === null || value === undefined) return 'nil';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error(`Lua number is not a safe integer: ${value}`);
    return String(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `{${value.map(luaValue).join(',')}}`;
  if (typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `[${JSON.stringify(key)}]=${luaValue(value[key])}`).join(',')}}`;
  }
  throw new Error(`Cannot encode ${typeof value} as Lua`);
}

export function lua53bBootstrap({ owner, scheduler, initialPublicState = {} }) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(owner || '')) throw new Error('lua@5.3b bootstrap owner must be a 43-character address');
  if (!/^[A-Za-z0-9_-]{43}$/.test(scheduler || '')) throw new Error('lua@5.3b bootstrap scheduler must be a 43-character address');
  return {
    ...initialPublicState,
    process: {
      commitments: { owner: { committer: owner, type: 'rsa-pss-sha512' } },
      'scheduler-location': scheduler,
    },
    'scheduler-location': scheduler,
  };
}

/** gov.lua (two owners and code upgrade), each file in its own scope. */
export function govSource() {
  return ['sha256.lua', 'gov.lua'].map((f) => `do\n${read(f)}\nend`).join('\n');
}

/**
 * Remove the contract's final full collect and put gov.lua in front of any
 * source that does not already carry it, then append the lua-patch runtime.
 */
export function adaptLua53b(source, bootstrap, { keepaliveKey = null, gcStep = 5000, includeGov = true } = {}) {
  if (!Number.isSafeInteger(gcStep) || gcStep < 1) throw new Error(`5.3b GC step must be a positive integer, got ${gcStep}`);
  const collect = 'collectgarbage("collect")';
  const at = source.lastIndexOf(collect);
  if (at === -1) throw new Error('5.3a contract has no final full collect');
  return [
    ...(includeGov && !source.includes(read('gov.lua')) ? [govSource()] : []),
    `${source.slice(0, at)}local _lua53b_collects_outside = true${source.slice(at + collect.length)}`,
    `Lua53bBootstrapBase = ${luaValue(bootstrap)}`,
    `Lua53bKeepaliveKey = ${luaValue(keepaliveKey)}`,
    `Lua53bGcStep = ${luaValue(gcStep)}`,
    'Lua53bPatchMode = true',
    read('lua53b.lua'),
  ].join('\n');
}

const prelude = () => [
  read('json.lua'),
  'local jsonx = (function()', read('jsonenc.lua'), 'end)()',
  'local encode, jsonObject = jsonx.encode, jsonx.object',
];

/** A staked DAO (dao.lua, docs/DAO.md) with its chat library. */
export function daoModuleSources() {
  return [...prelude(), 'local Chat = (function()', read('chat.lua'), 'end)()', read('dao.lua')].join('\n');
}

const DAO_SHARED_53B = { keepaliveKey: 'daocommit', includeGov: false };

/**
 * THE stake-dao/1 module every DAO is spawned from: no definition inside (the
 * DAO reads its own spawn message), no Gov, the scheduler as nominal owner.
 * Every DAO on a scheduler runs these exact bytes plus one nonce line, which
 * the launchpad checks (yap.lua `runsReference`).
 */
export function daoShared53bModuleSources({ scheduler }) {
  return adaptLua53b(daoModuleSources(), lua53bBootstrap({ owner: scheduler, scheduler }), DAO_SHARED_53B);
}

/** daoShared53bModuleSources() split around its bootstrap literal, for the browser. */
export function daoModuleTemplate() {
  const marker = '"__DAO_BOOTSTRAP__"';
  const whole = adaptLua53b(daoModuleSources(), '__DAO_BOOTSTRAP__', DAO_SHARED_53B);
  const at = whole.indexOf(marker);
  if (at === -1 || whole.indexOf(marker, at + 1) !== -1) throw new Error('The bootstrap marker must appear exactly once');
  return { prefix: whole.slice(0, at), suffix: whole.slice(at + marker.length) };
}

/** The launchpad: gov.lua (two owners, code upgrade) ahead of the contract. */
export function yapModuleSources() {
  return [govSource(), ...prelude(), read('yap.lua')].join('\n');
}

/** The launchpad on the patch runtime: its definition rides in the bootstrap. */
export function yap53bModuleSources({ owner, scheduler, definition }) {
  const bootstrap = lua53bBootstrap({ owner, scheduler });
  Object.assign(bootstrap.process, definition);
  return adaptLua53b(yapModuleSources(), bootstrap, { keepaliveKey: 'yapinfo' });
}

/** A unique copy of `code`: one `-- nonce:` line, the only difference the
 * launchpad's code check allows (yap.lua runsReference). */
export function withNonce(code, nonce = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`) {
  if (!/^[A-Za-z0-9_-]+$/.test(nonce)) throw new Error(`nonce must be id characters, got ${nonce}`);
  return `${code}\n-- nonce:${nonce}\n`;
}
