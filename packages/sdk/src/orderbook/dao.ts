import { aoClient, type AoBrowserClient } from '../transport/ao-client.js';
import type { HyperbeamTransport } from '../transport/hyperbeam.js';
import { readTokenAtoms } from './sharded.js';
import { EMPTY_STAKE, type DaoInfo, type DaoProposal, type DaoSide, type DaoStake } from './dao-model.js';

export * from './dao-model.js';

type Tags = Array<{ name: string; value: string }>;
type SendOptions = Parameters<AoBrowserClient['send']>[1];
export type DaoSend = <T>(process: string, tags: Tags, options?: SendOptions) => Promise<T>;

export interface DaoClientConfiguration {
  /** The HyperBEAM transport every read and send goes through. */
  hb: HyperbeamTransport;
  node: string;
  /** The DAO process. Any stake-dao/1 process works. */
  process: string;
  send?: DaoSend;
  address?: () => Promise<string | null>;
}

export interface DaoSnapshot {
  info: DaoInfo;
  proposals: DaoProposal[];
  stake: DaoStake;
  /** The wallet's balance of the DAO's token, when the token publishes it per account (`readTokenAtoms`). */
  balance: string | null;
}

const ADDRESS = /^[A-Za-z0-9_-]{43}$/;
const tags = (record: Record<string, string | bigint | number | undefined>): Tags =>
  Object.entries(record).filter(([, value]) => value !== undefined && value !== '')
    .map(([name, value]) => ({ name, value: String(value) }));
const unwrap = <T>(value: T): T => {
  const error = (value as { error?: unknown } | null)?.error;
  if (error) throw new Error(String(error));
  return value;
};

/** A browser client for one stake-dao/1 process (DAO.md). */
export class DaoClient {
  readonly node: string;
  readonly process: string;
  private readonly ao: AoBrowserClient;
  private readonly hb: HyperbeamTransport;
  private readonly sendTo: DaoSend;
  private readonly address: () => Promise<string | null>;

  constructor({ hb, node, process, send, address }: DaoClientConfiguration) {
    this.hb = hb;
    this.ao = aoClient(hb, { node, process });
    this.node = this.ao.node;
    this.process = this.ao.process;
    this.sendTo = send ?? (<T,>(target: string, list: Tags, options: SendOptions = {}) =>
      aoClient(this.hb, { node: this.node, process: target }).send<T>(list, options));
    this.address = address ?? hb.activeAddress;
  }

  // Reads: published state, never a slot.

  async info(): Promise<DaoInfo> {
    const info = await this.ao.readJSON<DaoInfo>('daoinfo');
    if (!info) throw new Error('This process publishes no daoinfo.');
    if (info.Standard !== 'stake-dao/1') throw new Error('This process is not a stake-dao/1 DAO.');
    if (info.Configured !== true) throw new Error(info.Problem || 'This DAO is not configured.');
    const amounts = [info.ProposalThreshold, info.ProposalDeposit, info.TotalStaked,
      info.TotalCooling, info.TotalDeposits, info.Slashed];
    const counts = [info.RulesVersion, info.VotingPeriod, info.QuorumBps, info.PassBps,
      info.VetoBps, info.UnstakeDelay, info.MaxActiveProposals, info.MaxProposalsPerProposer,
      info.Stakers, info.Proposals, info.OpenProposals, info.PendingPayouts, info.Quarantined];
    if (!ADDRESS.test(info.Token) || !ADDRESS.test(info.SlashRecipient)
        || typeof info.Admin !== 'string' || (info.Admin !== '' && !ADDRESS.test(info.Admin))
        || typeof info.Name !== 'string' || typeof info.Ticker !== 'string'
        || !Number.isInteger(info.Denomination) || info.Denomination < 0 || info.Denomination > 18
        || amounts.some((value) => typeof value !== 'string' || !/^\d+$/.test(value))
        || counts.some((value) => !Number.isSafeInteger(value) || value < 0)) {
      throw new Error('This DAO publishes incomplete or invalid information.');
    }
    return info;
  }

  async proposals(): Promise<DaoProposal[]> {
    return (await this.ao.readJSON<DaoProposal[]>('proposals')) ?? [];
  }

  async stake(address: string): Promise<DaoStake> {
    return (await this.ao.readJSON<DaoStake>(`stake-${address}`)) ?? EMPTY_STAKE;
  }

  async tokenBalance(token: string, address: string): Promise<string | null> {
    return readTokenAtoms(aoClient(this.hb, { node: this.node, process: token }), address).catch(() => null);
  }

  async snapshot(address: string | null): Promise<DaoSnapshot> {
    const [info, proposals] = await Promise.all([this.info(), this.proposals()]);
    if (!address) return { info, proposals, stake: EMPTY_STAKE, balance: null };
    const [stake, balance] = await Promise.all([this.stake(address), this.tokenBalance(info.Token, address)]);
    return { info, proposals, stake, balance };
  }

  // Writes: one signature each.

  private async signer(): Promise<string> {
    const address = await this.address();
    if (!address || !ADDRESS.test(address)) throw new Error('Connect a wallet first.');
    return address;
  }

  private async send<T>(record: Record<string, string | bigint | number | undefined>,
    options: SendOptions = {}): Promise<T> {
    await this.signer();
    // Every DAO command can close proposals before its own handler runs,
    // including a rejected command. Those action/slash outboxes need delivery.
    return unwrap(await this.sendTo<T>(this.process, tags(record), { ...options, requiredOutbox: 'always' }));
  }

  /** Stake: a token Transfer to the DAO. Its Credit-Notice must be delivered, so the outbox is pushed. */
  async stakeTokens(atoms: bigint): Promise<void> {
    if (atoms <= 0n || atoms >= 2n ** 53n) {
      throw new Error('Stake must be between 1 and 9007199254740991 atomic units.');
    }
    const address = await this.signer();
    const { Token } = await this.info();
    const before = BigInt((await this.stake(address)).active);
    unwrap(await this.sendTo(Token, tags({ Action: 'Transfer', Recipient: this.process, Quantity: atoms }), {
      requiredOutbox: true,
      deliveryOptions: { confirm: async () => BigInt((await this.stake(address)).active) >= before + atoms },
    }));
  }

  /** A payout is a token Transfer in the DAO's outbox; confirmed by the wallet's balance, when readable. */
  private async payout<T extends { payout?: string }>(record: Record<string, string | bigint | undefined>,
    amountOf: (reply: T) => string | undefined): Promise<T> {
    const address = await this.signer();
    const { Token } = await this.info();
    const before = await this.tokenBalance(Token, address);
    return this.send<T>(record, {
      deliveryOptions: (value: unknown) => {
        const reply = value as T;
        // A no-payout or rejected command can still have swept an action or
        // slash. Its push must finish; a balance >= itself proves nothing.
        if (!reply?.payout || before === null) return {};
        const expected = BigInt(amountOf(reply) ?? 0);
        return {
          confirm: async () => {
            const balance = await this.tokenBalance(Token, address);
            return balance !== null && BigInt(balance) >= BigInt(before) + expected;
          },
        };
      },
    });
  }

  /** No amount means all of it, resolved here: the DAO refuses an Unstake that names none. */
  async unstake(atoms?: bigint) {
    const quantity = atoms ?? BigInt((await this.stake(await this.signer())).active);
    if (quantity <= 0n) throw new Error('Nothing is staked');
    return this.payout<{ unstaked: string; releaseAt: number; payout?: string }>(
      { Action: 'Unstake', Quantity: quantity }, (reply) => reply.payout && reply.unstaked);
  }

  withdraw() {
    return this.payout<{ withdrawn: string; payout?: string }>({ Action: 'Withdraw' }, (reply) => reply.withdrawn);
  }

  propose(proposal: { title: string; body?: string; link?: string;
    action?: { process: string; tags: Record<string, string> } }) {
    const { action } = proposal;
    return this.send<{ proposal: DaoProposal }>({
      Action: 'Propose', Title: proposal.title, Body: proposal.body, Link: proposal.link,
      'Exec-Process': action?.process, 'Exec-Tags': action ? JSON.stringify(action.tags) : undefined,
    });
  }

  vote(proposal: string, side: DaoSide) {
    return this.send<{ proposal: string; side: string; weight: string }>({ Action: 'Vote', Proposal: proposal, Side: side });
  }

  cancel(proposal: string) {
    return this.send<{ status: string }>({ Action: 'Cancel', Proposal: proposal });
  }

  /** Close what is due. Every message does this; this one says nothing else. */
  finalize() {
    return this.send<{ open: number }>({ Action: 'Finalize' });
  }
}
