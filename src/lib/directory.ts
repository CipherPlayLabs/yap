/**
 * Where the landing's DAO lists come from: the Yap launchpad (featured and
 * every registered DAO, contracts/yap.lua), and the DAOs this browser opened,
 * kept in localStorage.
 */
import { createAoClient } from '@runerealm/ao/client';
import deployment from '@/deployment.json';
import { readInfo, readListed, readRegistered, type Listed, type YapInfo } from '@/lib/launchpad';

export interface DaoRef { node: string; dao: string; name?: string; ticker?: string }

const ID = /^[A-Za-z0-9_-]{43}$/;
/** The deployed launchpad and its node, or null before the first deploy. */
export const LAUNCHPAD: { node: string; launchpad: string } | null =
  /^https?:\/\//.test(deployment.node) && ID.test(deployment.launchpad)
    ? { node: deployment.node.replace(/\/+$/, ''), launchpad: deployment.launchpad } : null;

const launchpad = () => LAUNCHPAD && createAoClient({ node: LAUNCHPAD.node, process: LAUNCHPAD.launchpad });

/** The launchpad's yapinfo (its featured DAOs); null before the first deploy. */
export function loadInfo(): Promise<YapInfo | null> {
  const client = launchpad();
  return client ? readInfo((key) => client.readJSON<unknown>(key)) : Promise.resolve(null);
}

/** Every registered DAO, newest first; empty before the first deploy. */
export function loadListed(): Promise<Listed[]> {
  const client = launchpad();
  return client ? readListed((key) => client.readJSON<unknown>(key)) : Promise.resolve([]);
}

/** Whether the launchpad lists `dao`; false before the first deploy or when it cannot be read. */
export function loadRegistered(dao: string): Promise<boolean> {
  const client = launchpad();
  return client ? readRegistered((key) => client.readJSON<unknown>(key), dao).catch(() => false) : Promise.resolve(false);
}

const KEY = 'yap-recent';
const LIMIT = 8;

export function recent(): DaoRef[] {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(list) ? list.filter((r) => r && typeof r.dao === 'string' && typeof r.node === 'string') : [];
  } catch { return []; }
}

export function remember(ref: DaoRef) {
  try {
    const list = [ref, ...recent().filter((r) => r.dao !== ref.dao)].slice(0, LIMIT);
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch { /* storage may be blocked */ }
}
