/**
 * The default stake-dao/1 interface (DAO.md): unbranded, and pointed at any
 * DAO by `?node=<url>&dao=<process id>`. Stake, propose, vote, and the admin's
 * rules form when the connected wallet is the admin.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BURN_ADDRESS, bpsPercent, canWithdraw, connectWallet, DAO_RULES, DAO_SIDES, DaoClient, daoDuration, daoTally,
  disconnectWallet, formatUnits, parseUnits, proposeRequirement, restoreWallet,
  type DaoInfo, type DaoProposal, type DaoRule, type DaoSnapshot, type WalletProviderId,
} from '@runerealm/orderbook/client';

const ID = /^[A-Za-z0-9_-]{43}$/;
const short = (address: string) => `${address.slice(0, 5)}…${address.slice(-4)}`;
const when = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const STATUS: Record<string, string> = {
  active: 'Voting', passed: 'Passed', rejected: 'Rejected', vetoed: 'Vetoed',
  'failed-quorum': 'No quorum', cancelled: 'Cancelled',
};
const message = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason));

function useTarget() {
  const params = new URLSearchParams(window.location.search);
  const [node, setNode] = useState(params.get('node') || import.meta.env.VITE_DAO_NODE || '');
  const [dao, setDao] = useState(params.get('dao') || '');
  const apply = (nextNode: string, nextDao: string) => {
    setNode(nextNode); setDao(nextDao);
    const url = new URL(window.location.href);
    url.searchParams.set('node', nextNode); url.searchParams.set('dao', nextDao);
    window.history.replaceState(null, '', url);
  };
  return { node, dao, apply };
}

export default function App() {
  const target = useTarget();
  const client = useMemo(() => {
    if (!/^https?:\/\//.test(target.node) || !ID.test(target.dao)) return null;
    return new DaoClient({ node: target.node, process: target.dao });
  }, [target.node, target.dao]);
  const [account, setAccount] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<DaoSnapshot | null>(null);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState('');
  const [line, setLine] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    void restoreWallet().then((wallet) => wallet && setAccount(wallet.address)).catch(() => undefined);
  }, []);
  const refresh = useCallback(async () => {
    if (!client) { setSnapshot(null); return; }
    try { setSnapshot(await client.snapshot(account)); setLoadError(''); }
    catch (reason) { setLoadError(message(reason)); }
  }, [client, account]);
  useEffect(() => {
    void refresh();
    const id = window.setInterval(() => void refresh(), 15_000);
    return () => window.clearInterval(id);
  }, [refresh]);

  const run = async (label: string, action: () => Promise<unknown>, done: string) => {
    setBusy(label); setLine(null);
    try { await action(); setLine({ ok: true, text: done }); await refresh(); }
    catch (reason) { setLine({ ok: false, text: message(reason) }); }
    finally { setBusy(''); }
  };
  const connect = (provider: WalletProviderId) => run('connect', async () => {
    setAccount((await connectWallet(provider)).address);
  }, 'Wallet connected');

  return (
    <div className="page">
      <header className="top">
        <strong>Staked DAO</strong>
        <TargetForm node={target.node} dao={target.dao} onApply={target.apply} />
        <div className="wallet">
          {account ? (
            <>
              <code>{short(account)}</code>
              <button type="button" onClick={() => { void disconnectWallet(); setAccount(null); }}>Disconnect</button>
            </>
          ) : (
            <>
              <button type="button" disabled={!!busy} onClick={() => void connect('injected')}>Connect Wander</button>
              <button type="button" disabled={!!busy} onClick={() => void connect('local')}>Local key</button>
            </>
          )}
        </div>
      </header>

      {line && <p className={line.ok ? 'line ok' : 'line bad'} role={line.ok ? 'status' : 'alert'}>{line.text}</p>}
      {!client ? (
        <p className="empty">Enter a node URL and a DAO process id.</p>
      ) : !snapshot ? (
        <p className="empty" role={loadError ? 'alert' : 'status'}>{loadError || 'Loading…'}</p>
      ) : (
        <Dao snapshot={snapshot} account={account} busy={busy} client={client} run={run} />
      )}
    </div>
  );
}

function TargetForm({ node, dao, onApply }: { node: string; dao: string; onApply: (node: string, dao: string) => void }) {
  const [n, setN] = useState(node);
  const [d, setD] = useState(dao);
  return (
    <form className="target" onSubmit={(event) => { event.preventDefault(); onApply(n.trim(), d.trim()); }}>
      <input placeholder="https://node" value={n} onChange={(e) => setN(e.target.value)} aria-label="Node URL" />
      <input placeholder="DAO process id" value={d} onChange={(e) => setD(e.target.value)} aria-label="DAO process id" />
      <button type="submit">Open</button>
    </form>
  );
}

type Run = (label: string, action: () => Promise<unknown>, done: string) => Promise<void>;
interface Props { snapshot: DaoSnapshot; account: string | null; busy: string; client: DaoClient; run: Run }

function Dao(props: Props) {
  const { info } = props.snapshot;
  const units = (atoms: string) => `${formatUnits(atoms, info.Denomination, 2)} ${info.Ticker}`;
  return (
    <>
      <section className="summary">
        <div><small>{info.Standard}</small><h1>{info.Name}</h1></div>
        <dl>
          <div><dt>Staked</dt><dd>{units(info.TotalStaked)}</dd></div>
          <div><dt>Stakers</dt><dd>{info.Stakers}</dd></div>
          <div><dt>Open</dt><dd>{info.OpenProposals}</dd></div>
          <div><dt>Proposals</dt><dd>{info.Proposals}</dd></div>
        </dl>
      </section>
      {info.Problem && <p className="line bad" role="alert">{info.Problem}</p>}
      <div className="grid">
        <aside>
          <Stake {...props} />
          <Rules info={info} />
          {props.account && info.Admin === props.account && <Admin {...props} />}
        </aside>
        <main>
          <Propose {...props} />
          <h2>Proposals</h2>
          {props.snapshot.proposals.length === 0 && <p className="empty">No proposals yet.</p>}
          {props.snapshot.proposals.map((p) => <Proposal key={p.id} proposal={p} {...props} />)}
        </main>
      </div>
    </>
  );
}

function Stake({ snapshot, account, busy, client, run }: Props) {
  const { info, stake, balance } = snapshot;
  const [amount, setAmount] = useState('');
  const [out, setOut] = useState('');
  if (!account) return <section className="card"><h3>Your stake</h3><p className="muted">Connect a wallet.</p></section>;
  const units = (atoms: string) => `${formatUnits(atoms, info.Denomination)} ${info.Ticker}`;
  const now = Date.now();
  return (
    <section className="card">
      <h3>Your stake</h3>
      <dl className="rows">
        <div><dt>Wallet</dt><dd>{balance === null ? '—' : units(balance)}</dd></div>
        <div><dt>Active</dt><dd>{units(stake.active)}</dd></div>
        <div><dt>Cooling</dt><dd>{units(stake.cooling)}</dd></div>
        {BigInt(stake.cooling) > 0n && <div><dt>Unlocks</dt><dd>{stake.releaseAt <= now ? 'now' : when(stake.releaseAt)}</dd></div>}
        {stake.lockedUntil > now && <div><dt>Vote lock</dt><dd>{when(stake.lockedUntil)}</dd></div>}
      </dl>
      <form className="inline" onSubmit={(e) => {
        e.preventDefault();
        void run('stake', () => client.stakeTokens(parseUnits(amount, info.Denomination)), `Staked ${amount}`)
          .then(() => setAmount(''));
      }}>
        <input inputMode="decimal" placeholder={`0 ${info.Ticker}`} value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="Amount to stake" />
        <button type="submit" className="primary" disabled={!!busy || !amount}>Stake</button>
      </form>
      <form className="inline" onSubmit={(e) => {
        e.preventDefault();
        void run('unstake', () => client.unstake(out ? parseUnits(out, info.Denomination) : undefined),
          `Unstaking; unlocks after ${daoDuration(info.UnstakeDelay)}`).then(() => setOut(''));
      }}>
        <input inputMode="decimal" placeholder="All" value={out} onChange={(e) => setOut(e.target.value)} aria-label="Amount to unstake" />
        <button type="submit" disabled={!!busy || BigInt(stake.active) === 0n}>Unstake</button>
      </form>
      <button type="button" className="wide" disabled={!!busy || !canWithdraw(stake, now)}
              onClick={() => void run('withdraw', () => client.withdraw(), 'Withdrawn')}>
        Withdraw {units(stake.cooling)}
      </button>
    </section>
  );
}

function Rules({ info }: { info: DaoInfo }) {
  const units = (atoms: string) => `${formatUnits(atoms, info.Denomination)} ${info.Ticker}`;
  const rows: Array<[string, string]> = [
    ['Token', short(info.Token)],
    ['Propose with', `${units(info.ProposalThreshold)} + ${units(info.ProposalDeposit)} deposit`],
    ['Voting period', daoDuration(info.VotingPeriod)],
    ['Quorum', bpsPercent(info.QuorumBps)],
    ['Pass', `> ${bpsPercent(info.PassBps)} yes`],
    ['Veto', info.VetoBps >= 10_000 ? 'Off' : `> ${bpsPercent(info.VetoBps)}`],
    ['Vetoed deposit', info.SlashRecipient === BURN_ADDRESS ? 'Burned' : short(info.SlashRecipient)],
    ['Unstake delay', daoDuration(info.UnstakeDelay)],
    ['Admin', info.Admin ? short(info.Admin) : 'None'],
    ['Rules version', String(info.RulesVersion)],
  ];
  return (
    <section className="card">
      <h3>Rules</h3>
      <dl className="rows">{rows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
    </section>
  );
}

function Propose({ snapshot, account, busy, client, run }: Props) {
  const { info, stake } = snapshot;
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [link, setLink] = useState('');
  if (!account) return null;
  const need = proposeRequirement(info);
  const enough = BigInt(stake.active) >= need;
  return (
    <form className="card" onSubmit={(e) => {
      e.preventDefault();
      void run('propose', () => client.propose({ title, body, link }), 'Proposal opened')
        .then(() => { setTitle(''); setBody(''); setLink(''); });
    }}>
      <h3>New proposal <small className="muted">needs {formatUnits(need, info.Denomination)} {info.Ticker} active</small></h3>
      <input placeholder="Title" maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} aria-label="Title" />
      <textarea placeholder="Details" maxLength={4000} value={body} onChange={(e) => setBody(e.target.value)} aria-label="Details" />
      <input placeholder="Link" maxLength={200} value={link} onChange={(e) => setLink(e.target.value)} aria-label="Link" />
      <button type="submit" className="primary" disabled={!!busy || !title || !enough}>
        {enough ? 'Open proposal' : 'Not enough stake'}
      </button>
    </form>
  );
}

function Proposal({ proposal: p, snapshot, account, busy, client, run }: Props & { proposal: DaoProposal }) {
  const { info, stake } = snapshot;
  const t = daoTally(p);
  const open = p.status === 'active';
  const mine = stake.votes[p.id];
  const share = (part: bigint) => (t.total > 0n ? Number((part * 10_000n) / t.total) / 100 : 0);
  const units = (atoms: bigint | string) => formatUnits(atoms, info.Denomination, 2);
  return (
    <article className="card proposal">
      <header><code>{p.id}</code><h3>{p.title}</h3><span className={`status ${p.status}`}>{STATUS[p.status]}</span></header>
      {p.body && <p className="body">{p.body}</p>}
      {p.link && <a href={p.link} target="_blank" rel="noreferrer noopener">{p.link}</a>}
      <div className="bar" aria-hidden="true">
        <i className="yes" style={{ width: `${share(t.yes)}%` }} />
        <i className="no" style={{ width: `${share(t.no)}%` }} />
        <i className="veto" style={{ width: `${share(t.veto)}%` }} />
        <i className="abstain" style={{ width: `${share(t.abstain)}%` }} />
      </div>
      <p className="muted">
        Yes {units(t.yes)} · No {units(t.no)} · Veto {units(t.veto)} · Abstain {units(t.abstain)}
        {' · '}quorum {units(t.total)} / {units(t.quorum)}
      </p>
      <p className="muted">
        {open ? `Ends ${when(p.endsAt)} · leaning ${STATUS[t.outcome].toLowerCase()}` : `Closed ${when(p.closedAt ?? p.endsAt)}`}
        {' · '}{p.voters} voters{BigInt(p.deposit) > 0n ? ` · ${units(p.deposit)} deposit` : ''}
        {mine ? ` · you voted ${DAO_SIDES.find((s) => s.stored === mine)?.label}` : ''}
      </p>
      {open && account && !mine && BigInt(stake.active) > 0n && (
        <div className="votes">
          {DAO_SIDES.map(({ side, label }) => (
            <button key={side} type="button" disabled={!!busy}
                    onClick={() => void run(`vote-${p.id}`, () => client.vote(p.id, side), `Voted ${label}`)}>{label}</button>
          ))}
        </div>
      )}
      {open && account === p.proposer && p.voters === 0 && (
        <button type="button" disabled={!!busy} onClick={() => void run('cancel', () => client.cancel(p.id), 'Cancelled')}>
          Cancel proposal
        </button>
      )}
    </article>
  );
}

function ruleValue(rule: DaoRule, info: DaoInfo): string {
  const raw = info[rule.key as keyof DaoInfo];
  if (rule.kind === 'atoms') return formatUnits(String(raw), info.Denomination, info.Denomination).replace(/,/g, '');
  if (rule.kind === 'ms') return String(Number(raw) / 86_400_000);
  if (rule.kind === 'bps') return String(Number(raw) / 100);
  return String(raw ?? '');
}
function ruleTag(rule: DaoRule, text: string, info: DaoInfo): string {
  if (rule.kind === 'atoms') return text.trim() === '0' ? '0' : parseUnits(text, info.Denomination).toString();
  if (rule.kind === 'ms') return String(Math.round(Number(text) * 86_400_000));
  if (rule.kind === 'bps') return String(Math.round(Number(text) * 100));
  return text.trim();
}
const UNIT: Record<string, string> = { ms: ' (days)', bps: ' (%)' };

function Admin({ snapshot, busy, client, run }: Props) {
  const { info } = snapshot;
  const initial = useMemo(() => Object.fromEntries(DAO_RULES.map((r) => [r.tag, ruleValue(r, info)])), [info]);
  const [values, setValues] = useState(initial);
  const [nextAdmin, setNextAdmin] = useState('');
  const [confirm, setConfirm] = useState(false);
  useEffect(() => setValues(initial), [initial]);
  const changed = DAO_RULES.filter((r) => values[r.tag] !== initial[r.tag]);
  return (
    <section className="card">
      <h3>Admin <small className="muted">changes apply to new proposals</small></h3>
      <form onSubmit={(e) => {
        e.preventDefault();
        void run('rules', () => client.setRules(Object.fromEntries(changed.map((r) => [r.tag, ruleTag(r, values[r.tag], info)]))),
          'Rules updated');
      }}>
        {DAO_RULES.map((rule) => (
          <label key={rule.tag}>
            <span>{rule.label}{UNIT[rule.kind] ?? (rule.kind === 'atoms' ? ` (${info.Ticker})` : '')}</span>
            <input value={values[rule.tag] ?? ''} onChange={(e) => setValues({ ...values, [rule.tag]: e.target.value })} />
          </label>
        ))}
        <button type="submit" className="primary wide" disabled={!!busy || changed.length === 0}>Save changes</button>
      </form>
      <form className="inline" onSubmit={(e) => { e.preventDefault(); void run('transfer', () => client.transferAdmin(nextAdmin.trim()), 'Admin transferred'); }}>
        <input placeholder="New admin address" value={nextAdmin} onChange={(e) => setNextAdmin(e.target.value)} aria-label="New admin address" />
        <button type="submit" disabled={!!busy || !ID.test(nextAdmin.trim())}>Transfer</button>
      </form>
      <button type="button" className={confirm ? 'wide danger' : 'wide'} disabled={!!busy} onClick={() => {
        if (!confirm) { setConfirm(true); return; }
        setConfirm(false);
        void run('renounce', () => client.renounceAdmin(), 'Admin renounced');
      }}>{confirm ? 'Renounce permanently?' : 'Renounce admin'}</button>
    </section>
  );
}
