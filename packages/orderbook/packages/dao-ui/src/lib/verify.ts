/**
 * What a write is checked against before it is signed. A DAO's own daoinfo
 * declares its token's decimals and ticker; the token's `tokeninfo`, read from
 * a trusted node, is what amounts are converted with. A proposal is voted on
 * only when a trusted node shows the same proposal. Pure: no network.
 */
import type { DaoProposal, DaoSnapshot } from '@runerealm/orderbook-client';

export interface TokenFacts { decimals: number | null; ticker: string }

/** A token's own decimals and ticker from its published tokeninfo; unknown when absent or malformed. */
export function tokenFacts(raw: unknown): TokenFacts {
  const info = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const text = typeof info.Denomination === 'number' || typeof info.Denomination === 'string' ? String(info.Denomination).trim() : '';
  const decimals = /^\d{1,2}$/.test(text) && Number(text) <= 18 ? Number(text) : null;
  return { decimals, ticker: typeof info.Ticker === 'string' ? info.Ticker : '' };
}

/**
 * The snapshot with the token's own decimals and ticker in place of the DAO's,
 * and why staking is refused: the token's decimals are unknown, or differ
 * from what the DAO declares.
 */
export function trustUnits(snapshot: DaoSnapshot, token: TokenFacts): { snapshot: DaoSnapshot; problem: string } {
  const { info } = snapshot;
  if (token.decimals === null) return { snapshot, problem: 'Decimals unknown' };
  return {
    snapshot: { ...snapshot, info: { ...info, Denomination: token.decimals, Ticker: token.ticker || info.Ticker } },
    problem: token.decimals === info.Denomination ? '' : 'Decimals mismatch',
  };
}

const actionKey = (action: DaoProposal['action']) => (action
  ? JSON.stringify([action.process, Object.entries(action.tags ?? {}).sort(([a], [b]) => a.localeCompare(b))])
  : '');

/** The same proposal: what a voter reads and what it would do. Tallies and status may move. */
export function sameProposal(a: DaoProposal | undefined, b: DaoProposal | undefined): boolean {
  return !!a && !!b && a.id === b.id && a.proposer === b.proposer && a.title === b.title
    && (a.body ?? '') === (b.body ?? '') && (a.link ?? '') === (b.link ?? '') && actionKey(a.action) === actionKey(b.action);
}

/** Signed DAO commands (Dao.tsx labels): checked against a trusted node first. */
export const CHECKED = /^(stake|unstake|withdraw|propose|cancel|finalize|vote-.+)$/;
/** The ones an unverified DAO asks about before the first. */
export const ASKED = /^(stake|propose|vote-.+)$/;
