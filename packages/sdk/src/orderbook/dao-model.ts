/*
 * The stake-dao/1 model (DAO.md): the shapes a DAO publishes and the same
 * arithmetic dao.lua closes a proposal with, so a screen can show where a
 * vote stands without asking the process. Pure: no network, no wallet.
 */

export interface DaoInfo {
  Standard: string; Name: string; Token: string; Ticker: string; Denomination: number;
  Admin: string; RulesVersion: number;
  ProposalThreshold: string; ProposalDeposit: string;
  /** Floor on the threshold as a share of active stake, and what proposing needs now (threshold + deposit). */
  ProposalFloorBps?: number; ProposalRequirement?: string;
  VotingPeriod: number; QuorumBps: number; PassBps: number; VetoBps: number;
  SlashRecipient: string; UnstakeDelay: number;
  MaxActiveProposals: number; MaxProposalsPerProposer: number;
  TotalStaked: string; TotalCooling: string; TotalDeposits: string; Slashed: string;
  Stakers: number; Proposals: number; OpenProposals: number; PendingPayouts: number;
  Quarantined: number; Configured: boolean; Problem?: string;
}

export type DaoStatus = 'active' | 'passed' | 'rejected' | 'vetoed' | 'failed-quorum' | 'cancelled';
export type DaoStoredSide = 'yes' | 'no' | 'veto' | 'abstain';

export interface DaoProposal {
  id: string; proposer: string; title: string; body: string; link: string; status: DaoStatus;
  createdAt: number; endsAt: number; closedAt?: number;
  snapshot: string; quorum: string;
  yes: string; no: string; abstain: string; veto: string;
  deposit: string; slashRecipient: string; passBps: number; vetoBps: number; rulesVersion: number;
  voters: number;
  /** The one message a passed proposal sends when it closes. */
  action?: DaoAction;
}

export interface DaoAction {
  process: string;
  tags: Record<string, string>;
  executed: boolean;
  executedAt?: number;
}

export interface DaoStake {
  active: string; cooling: string; releaseAt: number; lockedUntil: number;
  /** Stake credited at or after `recentAt`: it does not vote on proposals opened by then. */
  recent?: string; recentAt?: number;
  votes: Record<string, DaoStoredSide>;
}

export const EMPTY_STAKE: DaoStake = { active: '0', cooling: '0', releaseAt: 0, lockedUntil: 0, votes: {} };

/** The Side tag a vote is sent with, and what dao.lua stores it as. */
export const DAO_SIDES = [
  { side: 'Yes', stored: 'yes', label: 'Yes' },
  { side: 'No', stored: 'no', label: 'No' },
  { side: 'NoWithVeto', stored: 'veto', label: 'No with veto' },
  { side: 'Abstain', stored: 'abstain', label: 'Abstain' },
] as const;
export type DaoSide = typeof DAO_SIDES[number]['side'];

export const BURN_ADDRESS = '0'.repeat(43);
const BPS = 10_000n;
const big = (value: string | number | undefined) => BigInt(String(value ?? 0));
const shareFloor = (x: bigint, bps: number) => (x * BigInt(bps)) / BPS;

export interface DaoTally {
  yes: bigint; no: bigint; abstain: bigint; veto: bigint; total: bigint; quorum: bigint;
  quorumMet: boolean;
  /** The status the proposal would close with if voting ended now. */
  outcome: Exclude<DaoStatus, 'active' | 'cancelled'>;
}

/** dao.lua `outcome`, judged by the rules the proposal opened with. */
export function tally(p: DaoProposal): DaoTally {
  const yes = big(p.yes); const no = big(p.no); const abstain = big(p.abstain); const veto = big(p.veto);
  const total = yes + no + abstain + veto;
  const quorum = big(p.quorum);
  const quorumMet = total >= quorum;
  const outcome = !quorumMet ? 'failed-quorum'
    : veto > shareFloor(total, p.vetoBps ?? 10_000) ? 'vetoed'
      : yes > shareFloor(yes + no + veto, p.passBps ?? 0) ? 'passed'
        : 'rejected';
  return { yes, no, abstain, veto, total, quorum, quorumMet, outcome };
}

/**
 * Active stake a wallet needs to open a proposal, and never nothing: the DAO's
 * published `ProposalRequirement` (threshold floored at a share of all stake,
 * plus deposit), else threshold plus deposit for a DAO that predates it.
 */
export function proposeRequirement(
  info: Pick<DaoInfo, 'ProposalThreshold' | 'ProposalDeposit' | 'ProposalRequirement'>,
): bigint {
  const need = info.ProposalRequirement !== undefined ? big(info.ProposalRequirement)
    : big(info.ProposalThreshold) + big(info.ProposalDeposit);
  return need > 0n ? need : 1n;
}

/** dao.lua `weightOn`: the stake a vote on `p` carries -- recent stake does not count on a proposal opened before it. */
export function voteWeight(stake: DaoStake, p: Pick<DaoProposal, 'createdAt'>): bigint {
  const active = big(stake.active);
  const recent = big(stake.recent);
  const weight = recent > 0n && (stake.recentAt ?? 0) >= p.createdAt ? active - recent : active;
  return weight > 0n ? weight : 0n;
}

export function canWithdraw(stake: DaoStake, now = Date.now()): boolean {
  return big(stake.cooling) > 0n && now >= stake.releaseAt;
}

/** Whole basis points as a percent, e.g. 3334 -> "33.34%". */
export const percent = (bps: number) => `${(bps / 100).toFixed(bps % 100 ? 2 : 0)}%`;

/** A duration in ms as the largest whole unit that fits, e.g. "14 d", "3 h". */
export function duration(ms: number): string {
  const units: Array<[string, number]> = [['d', 86_400_000], ['h', 3_600_000], ['m', 60_000], ['s', 1000]];
  for (const [unit, size] of units) if (ms >= size) return `${Math.floor(ms / size)} ${unit}`;
  return '0 s';
}

/**
 * The rules Admin.SetRules may change, with how each is entered. Token,
 * ticker and denomination are absent on purpose: they never change.
 */
export const DAO_RULES = [
  { tag: 'Dao-Name', key: 'Name', kind: 'text', label: 'Name' },
  { tag: 'Proposal-Threshold', key: 'ProposalThreshold', kind: 'atoms', label: 'Proposal threshold' },
  { tag: 'Proposal-Deposit', key: 'ProposalDeposit', kind: 'atoms', label: 'Proposal deposit' },
  { tag: 'Voting-Period', key: 'VotingPeriod', kind: 'ms', label: 'Voting period' },
  { tag: 'Quorum-Bps', key: 'QuorumBps', kind: 'bps', label: 'Quorum' },
  { tag: 'Pass-Bps', key: 'PassBps', kind: 'bps', label: 'Pass above' },
  { tag: 'Veto-Bps', key: 'VetoBps', kind: 'bps', label: 'Veto above' },
  { tag: 'Slash-Recipient', key: 'SlashRecipient', kind: 'address', label: 'Slash recipient' },
  { tag: 'Unstake-Delay', key: 'UnstakeDelay', kind: 'ms', label: 'Unstake delay' },
  { tag: 'Max-Active-Proposals', key: 'MaxActiveProposals', kind: 'count', label: 'Open proposals' },
  { tag: 'Max-Proposals-Per-Proposer', key: 'MaxProposalsPerProposer', kind: 'count', label: 'Per proposer' },
] as const;
export type DaoRule = typeof DAO_RULES[number];
