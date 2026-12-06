/** One stake-dao/1 DAO: header, stake panel, rules and proposals. */
import { useEffect, useId, useState, type ReactNode } from 'react';
import { AlertTriangle, ArrowLeft, Clock, ExternalLink, MessageSquarePlus, Plus, ShieldCheck, X, Zap } from 'lucide-react';
import {
  BURN_ADDRESS, bpsPercent, canWithdraw, DAO_SIDES, DaoClient, daoDuration, daoTally,
  formatUnits, parseUnits, proposeRequirement, voteWeight,
  type DaoInfo, type DaoProposal, type DaoSide, type DaoSnapshot,
} from '@runerealm/orderbook-client';
import { Badge, type BadgeProps } from './ui/badge';
import { Button } from './ui/button';
import { Card, CardContent, CardHeader, CardTitle } from './ui/card';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Progress } from './ui/progress';
import { RadioGroup, RadioGroupItem } from './ui/radio-group';
import { Table, TableBody, TableCell, TableHead, TableRow } from './ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs';
import { Textarea } from './ui/textarea';
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip';
import { cn, HIT } from './lib/utils';
import { ID, remaining, short, when } from './lib/format';
import { proposalLink, proposalPhase } from './lib/proposal-state';
import { DaoChat } from './Chat';

const STATUS: Record<string, string> = {
  active: 'Voting', passed: 'Passed', rejected: 'Rejected', vetoed: 'Vetoed',
  'failed-quorum': 'No quorum', cancelled: 'Cancelled',
  'awaiting-finalization': 'Awaiting finalization',
};
const STATUS_BADGE: Record<string, BadgeProps['variant']> = {
  active: 'live', passed: 'yes', rejected: 'no', vetoed: 'veto', 'failed-quorum': 'muted', cancelled: 'muted',
  'awaiting-finalization': 'muted',
};

export type Run = (label: string, action: () => Promise<unknown>, done: string) => Promise<boolean>;
export interface DaoProps {
  /** One section at a time behind a view picker; applied on phones (under 768px) only. */
  compact?: boolean;
  snapshot: DaoSnapshot; account: string | null; busy: string; client: DaoClient; run: Run;
  /** Shown as the stake card's button when no wallet is connected. */
  onConnect?: () => void;
  /** Extra controls in the DAO header. */
  actions?: ReactNode;
  /** Not on the host's list of DAOs: name and admin are only what the DAO says. */
  unverified?: boolean;
  /** Why staking is refused (e.g. "Decimals mismatch"), shown on the Stake button. */
  blocked?: string;
}
type Props = DaoProps;

/** `?p=<id>` is the open proposal, so a proposal is a link and Back works. */
function useProposalParam(): [string | null, (id: string | null) => void] {
  const read = () => new URLSearchParams(window.location.search).get('p');
  const [id, setId] = useState(read);
  useEffect(() => {
    const onPop = () => setId(read());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const select = (next: string | null) => {
    const url = new URL(window.location.href);
    if (next) url.searchParams.set('p', next); else url.searchParams.delete('p');
    window.history.pushState(null, '', url);
    setId(next);
    window.scrollTo({ top: 0 });
  };
  return [id, select];
}

const PHONE = '(max-width: 767px)';
/** `compact` as asked for, but only on a phone: a tablet has room for the whole page. */
function usePhoneCompact(compact?: boolean) {
  const [phone, setPhone] = useState(() => typeof window !== 'undefined' && window.matchMedia(PHONE).matches);
  useEffect(() => {
    const query = window.matchMedia(PHONE);
    const update = () => setPhone(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return !!compact && phone;
}

/** The compact view's section picker. */
function ViewSelect({ value, options, onChange }: { value: string; options: string[]; onChange: (value: string) => void }) {
  const id = useId();
  return (
    <div className="flex items-center gap-3">
      <Label htmlFor={id} className="text-sm font-normal text-muted-foreground">View</Label>
      <select id={id} value={value} onChange={(e) => onChange(e.target.value)}
              className="yap-input h-11 min-w-0 flex-1 rounded-xl border-2 border-input bg-card px-3 font-sans text-base font-normal text-foreground focus-visible:border-primary focus-visible:outline-none">
        {options.map((name) => <option key={name}>{name}</option>)}
      </select>
    </div>
  );
}

function useNow(every = 1_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), every);
    return () => window.clearInterval(timer);
  }, [every]);
  return now;
}

const FILTERS: Array<{ key: string; label: string; match: (p: DaoProposal) => boolean }> = [
  { key: 'active', label: 'Active', match: (p) => p.status === 'active' },
  { key: 'passed', label: 'Passed', match: (p) => p.status === 'passed' },
  { key: 'closed', label: 'Closed', match: (p) => p.status !== 'active' && p.status !== 'passed' },
  { key: 'all', label: 'All', match: () => true },
];

export function Dao(outer: DaoProps) {
  const props = { ...outer, compact: usePhoneCompact(outer.compact) };
  const { info, proposals } = props.snapshot;
  const [selected, select] = useProposalParam();
  const [section, setSection] = useState('Proposals');
  const show = (name: string) => !props.compact || section === name;
  const [filter, setFilter] = useState(() => (proposals.some((p) => p.status === 'active') ? 'active' : 'all'));
  const now = useNow();
  const current = proposals.find((p) => p.id === selected) ?? null;
  if (current) return <ProposalPage key={current.id} proposal={current} now={now} onBack={() => select(null)} {...props} />;
  const shown = proposals.filter(FILTERS.find((f) => f.key === filter)!.match);
  return (
    <div className="space-y-6">
      {props.compact && <ViewSelect value={section} onChange={setSection} options={['Proposals', 'Stake', 'Overview', 'Rules', 'Chat']} />}
      {show('Overview') && <DaoHeader {...props} />}
      {info.Problem && (
        <Card className="flex items-start gap-3 border-destructive/40 p-4 text-sm" role="alert">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />{info.Problem}
        </Card>
      )}
      <div className={cn("grid items-start gap-6", !props.compact && "lg:grid-cols-[360px_minmax(0,1fr)]")}>
        {(show('Stake') || show('Rules')) && <aside className="space-y-6">
          {show('Stake') && <Stake {...props} />}
          {show('Rules') && <Rules info={info} unverified={props.unverified} />}
        </aside>}
        <section className="order-first min-w-0 space-y-4 lg:order-none">
          {show('Proposals') && <>
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-2xl font-bold">Proposals</h2>
            <Propose {...props} />
          </div>
          {proposals.length > 0 && <Tabs value={filter} onValueChange={setFilter}>
            <TabsList className="w-full sm:w-auto">
              {FILTERS.map((f) => (
                <TabsTrigger key={f.key} value={f.key} className="gap-1 px-2 text-xs sm:gap-1.5 sm:px-4 sm:text-sm">
                  {f.label}<span className="num text-xs text-muted-foreground">{proposals.filter(f.match).length}</span>
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>}
          {shown.length === 0 && (
            <Card className="grid place-items-center gap-2 border-dashed p-10 text-center text-muted-foreground shadow-none">
              <MessageSquarePlus className="h-8 w-8 text-primary" />
              {proposals.length === 0 ? 'No proposals yet.' : 'Nothing here.'}
            </Card>
          )}
          {shown.map((p) => <ProposalCard key={p.id} proposal={p} info={info} now={now} onOpen={() => select(p.id)} />)}
          </>}
          {show('Chat') && <DaoChat node={props.client.node} room={props.client.process} token={info.Token} ticker={info.Ticker}
                   account={props.account} busy={props.busy} run={props.run}
                   canPost={BigInt(props.snapshot.stake.active) > 0n} onConnect={props.onConnect} />}
        </section>
      </div>
    </div>
  );
}

function Stat({ label, value, sub, className }: { label: string; value: React.ReactNode; sub?: string; className?: string }) {
  return (
    <div className={cn('min-w-0 rounded-2xl bg-background/70 p-3.5 sm:p-4', className)}>
      <div className="text-xs font-medium text-muted-foreground">{label}</div>
      <div className="num mt-1 truncate font-display text-xl font-bold sm:text-2xl">{value}</div>
      {sub && <div className="text-xs text-muted-foreground">{sub}</div>}
    </div>
  );
}

function DaoHeader({ snapshot, actions, unverified }: Props) {
  const { info } = snapshot;
  const units = (atoms: string) => formatUnits(atoms, info.Denomination, 2);
  return (
    <Card className="relative overflow-hidden rounded-3xl border-0 bg-secondary p-5 sm:p-7">
      <div className="pointer-events-none absolute -right-10 -top-10 h-40 w-40 rounded-full bg-coral/25 blur-2xl" />
      <div className="relative flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          {unverified && <Badge variant="veto" className="mb-2"><AlertTriangle className="h-3 w-3" />Unverified DAO</Badge>}
          <h1 className="break-words text-3xl font-extrabold text-secondary-foreground [text-wrap:balance] sm:text-4xl">{info.Name}</h1>
          <Tooltip>
            <TooltipTrigger asChild>
              <span tabIndex={0} className="num mt-1 inline-block cursor-default font-mono text-sm text-muted-foreground">
                {info.Ticker} · {short(info.Token)}
              </span>
            </TooltipTrigger>
            <TooltipContent className="font-mono">{info.Token}</TooltipContent>
          </Tooltip>
        </div>
        {actions && <div className="flex items-center gap-2">{actions}</div>}
      </div>
      <div className="relative mt-5 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        <Stat label="Total staked" value={units(info.TotalStaked)} sub={info.Ticker} />
        <Stat label="Stakers" value={info.Stakers} />
        <Stat label="Open" value={info.OpenProposals} />
        <Stat label="Proposals" value={info.Proposals} />
      </div>
    </Card>
  );
}

function Rows({ rows }: { rows: Array<[string, React.ReactNode]> }) {
  return (
    <Table>
      <TableBody>
        {rows.map(([k, v]) => <TableRow key={k}><TableHead className="whitespace-nowrap">{k}</TableHead><TableCell>{v}</TableCell></TableRow>)}
      </TableBody>
    </Table>
  );
}

function Stake({ snapshot, account, busy, client, run, onConnect, blocked }: Props) {
  const { info, stake, balance } = snapshot;
  const [amount, setAmount] = useState('');
  const [out, setOut] = useState('');
  if (!account) {
    return (
      <Card>
        <CardHeader><CardTitle>Your stake</CardTitle></CardHeader>
        <CardContent className="text-sm text-muted-foreground">
          {onConnect ? <Button size="lg" className="w-full" onClick={onConnect}>Connect wallet</Button> : 'Connect a wallet.'}
        </CardContent>
      </Card>
    );
  }
  const units = (atoms: string) => `${formatUnits(atoms, info.Denomination)} ${info.Ticker}`;
  const now = Date.now();
  /** The typed amount in atoms; null when it is not a positive amount. */
  const atomsOf = (value: string) => {
    try { const atoms = parseUnits(value, info.Denomination); return atoms > 0n ? atoms : null; } catch { return null; }
  };
  const staking = atomsOf(amount);
  const overWallet = staking !== null && balance !== null && staking > BigInt(balance);
  const unstaking = out ? atomsOf(out) : BigInt(stake.active);
  const overStake = unstaking !== null && unstaking > BigInt(stake.active);
  const rows: Array<[string, React.ReactNode]> = [
    ['Wallet', balance === null ? '—' : units(balance)],
    ['Active', units(stake.active)],
    ['Cooling', units(stake.cooling)],
  ];
  if (BigInt(stake.cooling) > 0n) rows.push(['Unlocks', stake.releaseAt <= now ? 'now' : when(stake.releaseAt)]);
  if (stake.lockedUntil > now) rows.push(['Vote lock', when(stake.lockedUntil)]);
  return (
    <Card>
      <CardHeader className="pb-2"><CardTitle>Your stake</CardTitle></CardHeader>
      <CardContent>
        <Rows rows={rows} />
        <Tabs defaultValue="stake" className="mt-4">
          <TabsList className="w-full">
            <TabsTrigger value="stake">Stake</TabsTrigger>
            <TabsTrigger value="unstake">Unstake</TabsTrigger>
            <TabsTrigger value="withdraw">Withdraw</TabsTrigger>
          </TabsList>
          <TabsContent value="stake">
            <form className="grid gap-3" onSubmit={(e) => {
              e.preventDefault();
              void run('stake', () => client.stakeTokens(parseUnits(amount, info.Denomination)), `Staked ${amount}`)
                .then((ok) => ok && setAmount(''));
            }}>
              <AmountInput value={amount} onChange={setAmount} ticker={info.Ticker} placeholder="0" label="Amount to stake"
                           onMax={balance !== null && BigInt(balance) > 0n ? () => setAmount(formatUnits(balance, info.Denomination, info.Denomination).replace(/,/g, '')) : undefined} />
              <Button type="submit" size="lg" disabled={!!busy || !!blocked || staking === null || overWallet}>
                {blocked || (overWallet ? `Not enough ${info.Ticker}` : 'Stake')}
              </Button>
            </form>
          </TabsContent>
          <TabsContent value="unstake">
            <form className="grid gap-3" onSubmit={(e) => {
              e.preventDefault();
              void run('unstake', () => client.unstake(out ? parseUnits(out, info.Denomination) : undefined),
                `Unstaking; unlocks after ${daoDuration(info.UnstakeDelay)}`).then((ok) => ok && setOut(''));
            }}>
              <AmountInput value={out} onChange={setOut} ticker={info.Ticker} placeholder="All" label="Amount to unstake" />
              <Button type="submit" size="lg" variant="secondary" disabled={!!busy || !unstaking || overStake}>
                {overStake ? 'More than staked' : 'Unstake'}
              </Button>
              <p className="text-center text-xs text-muted-foreground">Delay {daoDuration(info.UnstakeDelay)}</p>
            </form>
          </TabsContent>
          <TabsContent value="withdraw" className="grid gap-3">
            <div className="rounded-2xl bg-muted p-4 text-center">
              <div className="text-xs text-muted-foreground">Cooling</div>
              <div className="num font-display text-2xl font-bold">{units(stake.cooling)}</div>
            </div>
            <Button size="lg" variant="coral" disabled={!!busy || !canWithdraw(stake, now)}
                    onClick={() => void run('withdraw', () => client.withdraw(), 'Withdrawn')}>
              Withdraw
            </Button>
          </TabsContent>
        </Tabs>
      </CardContent>
    </Card>
  );
}

function AmountInput({ value, onChange, ticker, placeholder, label, onMax }: {
  value: string; onChange: (v: string) => void; ticker: string; placeholder: string; label: string; onMax?: () => void;
}) {
  return (
    <div className="relative">
      <Input inputMode="decimal" className={cn('num h-12 text-lg sm:text-lg', onMax ? 'pr-32' : 'pr-20')} placeholder={placeholder} value={value}
             onChange={(e) => onChange(e.target.value)} aria-label={label} />
      <div className="absolute inset-y-0 right-4 flex items-center gap-2">
        {onMax && <Button type="button" variant="ghost" size="sm" className={cn(HIT, 'h-8 px-2 text-xs')} onClick={onMax}>Max</Button>}
        <span className="text-sm font-semibold text-muted-foreground">{ticker}</span>
      </div>
    </div>
  );
}

function Rules({ info, unverified }: { info: DaoInfo; unverified?: boolean }) {
  const units = (atoms: string) => `${formatUnits(atoms, info.Denomination)} ${info.Ticker}`;
  const said = unverified ? ' (self-reported)' : '';
  const rows: Array<[string, string]> = [
    ...(unverified ? [['Name (self-reported)', info.Name] as [string, string]] : []),
    ['Token', short(info.Token)],
    ['Propose with', `${units(info.ProposalThreshold)} + ${units(info.ProposalDeposit)} deposit`],
    ['Voting period', daoDuration(info.VotingPeriod)],
    ['Quorum', bpsPercent(info.QuorumBps)],
    ['Pass', `> ${bpsPercent(info.PassBps)} yes`],
    ['Veto', info.VetoBps >= 10_000 ? 'Off' : `> ${bpsPercent(info.VetoBps)}`],
    ['Vetoed deposit', info.SlashRecipient === BURN_ADDRESS ? 'Burned' : short(info.SlashRecipient)],
    ['Unstake delay', daoDuration(info.UnstakeDelay)],
    [`Admin${said}`, info.Admin ? short(info.Admin) : 'None'],
    ['Rules version', String(info.RulesVersion)],
  ];
  return (
    <Card>
      <CardHeader className="pb-2"><CardTitle>Rules</CardTitle></CardHeader>
      <CardContent><Rows rows={rows} /></CardContent>
    </Card>
  );
}

/** dao.lua `readAction` limits. */
const EXEC_TAGS_MAX = 16;
const EXEC_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
type TagRow = { name: string; value: string };

function Propose({ snapshot, account, busy, client, run, onConnect }: Props) {
  const { info, stake } = snapshot;
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [link, setLink] = useState('');
  const [execProcess, setExecProcess] = useState('');
  const [rows, setRows] = useState<TagRow[]>([]);
  if (!account) return onConnect ? <Button variant="outline" onClick={onConnect}><MessageSquarePlus /> New proposal</Button> : null;
  const need = proposeRequirement(info);
  const enough = BigInt(stake.active) >= need;
  const hasAction = execProcess.trim() !== '' || rows.some((r) => r.name || r.value);
  const actionValid = !hasAction || (ID.test(execProcess.trim()) && rows.length > 0
    && rows.every((r) => EXEC_NAME.test(r.name.trim()) && r.value !== ''));
  const action = hasAction
    ? { process: execProcess.trim(), tags: Object.fromEntries(rows.map((r) => [r.name.trim(), r.value])) }
    : undefined;
  const setRow = (i: number, next: Partial<TagRow>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...next } : r)));
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button onClick={() => setOpen(true)}><MessageSquarePlus /> New proposal</Button>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New proposal</DialogTitle>
          <p className="num text-sm text-muted-foreground">Needs {formatUnits(need, info.Denomination)} {info.Ticker} active</p>
        </DialogHeader>
        <form className="grid gap-4" onSubmit={(e) => {
          e.preventDefault();
          void run('propose', () => client.propose({ title, body, link, action }), 'Proposal opened')
            .then((ok) => {
              if (ok) { setTitle(''); setBody(''); setLink(''); setExecProcess(''); setRows([]); setOpen(false); }
            });
        }}>
          <div className="grid gap-2">
            <Label htmlFor="p-title">Title</Label>
            <Input id="p-title" maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="p-body">Details</Label>
            <Textarea id="p-body" maxLength={4000} value={body} onChange={(e) => setBody(e.target.value)} />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="p-link">Link</Label>
            <Input id="p-link" maxLength={200} placeholder="https://" value={link} onChange={(e) => setLink(e.target.value)} />
          </div>
          <fieldset className="grid gap-2 rounded-2xl border p-3">
            <legend className="px-1 text-sm font-medium">Action <span className="text-muted-foreground">(optional)</span></legend>
            <Label htmlFor="p-exec" className="text-xs text-muted-foreground">Process</Label>
            <Input id="p-exec" className="font-mono" maxLength={43} placeholder="Process id" value={execProcess}
                   onChange={(e) => setExecProcess(e.target.value)} />
            {rows.map((row, i) => (
              <div key={i} className="flex gap-2">
                <Input className="font-mono" maxLength={64} placeholder="Tag" aria-label={`Tag ${i + 1} name`}
                       value={row.name} onChange={(e) => setRow(i, { name: e.target.value })} />
                <Input className="font-mono" maxLength={512} placeholder="Value" aria-label={`Tag ${i + 1} value`}
                       value={row.value} onChange={(e) => setRow(i, { value: e.target.value })} />
                <Button type="button" variant="ghost" size="icon" aria-label="Remove tag"
                        onClick={() => setRows(rows.filter((_, j) => j !== i))}><X /></Button>
              </div>
            ))}
            <Button type="button" variant="outline" size="sm" className="justify-self-start"
                    disabled={rows.length >= EXEC_TAGS_MAX}
                    onClick={() => setRows([...rows, { name: rows.length ? '' : 'Action', value: '' }])}>
              <Plus /> Tag
            </Button>
          </fieldset>
          <DialogFooter>
            <Button type="submit" size="lg" disabled={!!busy || !title || !enough || !actionValid}>
              {enough ? 'Open proposal' : 'Not enough stake'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Where a proposal stands: quorum turnout and the Yes share against the pass line. */
function standing(p: DaoProposal) {
  const t = daoTally(p);
  const pct = (part: bigint, whole: bigint) => (whole > 0n ? Number((part * 10_000n) / whole) / 100 : 0);
  return {
    t,
    share: (part: bigint) => pct(part, t.total),
    quorum: t.quorum > 0n ? Math.min(100, pct(t.total, t.quorum)) : 100,
    yesShare: pct(t.yes, t.yes + t.no + t.veto),
    passLine: (p.passBps ?? 0) / 100,
  };
}

function TallyBar({ p }: { p: DaoProposal }) {
  const { t, share } = standing(p);
  return (
    <div className="flex h-3 w-full overflow-hidden rounded-full bg-muted" aria-hidden="true">
      <i className="bg-yes" style={{ width: `${share(t.yes)}%` }} />
      <i className="bg-no" style={{ width: `${share(t.no)}%` }} />
      <i className="bg-veto" style={{ width: `${share(t.veto)}%` }} />
      <i className="bg-abstain" style={{ width: `${share(t.abstain)}%` }} />
    </div>
  );
}

function Meters({ p, info }: { p: DaoProposal; info: DaoInfo }) {
  const { t, quorum, yesShare, passLine } = standing(p);
  const units = (atoms: bigint | string) => formatUnits(atoms, info.Denomination, 2);
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="space-y-1.5">
        <div className="flex justify-between text-xs"><span className="text-muted-foreground">Quorum</span>
          <span className="num font-semibold">{units(t.total)} / {units(t.quorum)}</span></div>
        <Progress value={quorum} indicatorClassName={t.quorumMet ? 'bg-yes' : 'bg-primary'} />
      </div>
      <div className="space-y-1.5">
        <div className="flex justify-between text-xs"><span className="text-muted-foreground">Yes vs pass line</span>
          <span className="num font-semibold">{yesShare.toFixed(1)}% / &gt;{passLine}%</span></div>
        <div className="relative">
          <Progress value={yesShare} indicatorClassName="bg-yes" />
          <span className="absolute -top-0.5 h-3.5 w-0.5 rounded bg-foreground/70" style={{ left: `${passLine}%` }} />
        </div>
      </div>
    </div>
  );
}

function Tallies({ p, info }: { p: DaoProposal; info: DaoInfo }) {
  const { t } = standing(p);
  const units = (atoms: bigint) => formatUnits(atoms, info.Denomination, 2);
  const items: Array<[string, bigint, string]> = [
    ['Yes', t.yes, 'bg-yes'], ['No', t.no, 'bg-no'], ['Veto', t.veto, 'bg-veto'], ['Abstain', t.abstain, 'bg-abstain'],
  ];
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
      {items.map(([label, value, dot]) => (
        <span key={label} className="inline-flex items-center gap-1.5">
          <i className={cn('h-2 w-2 rounded-full', dot)} />
          <span className="text-muted-foreground">{label}</span>
          <span className="num font-semibold">{units(value)}</span>
        </span>
      ))}
      <span className="text-muted-foreground">{info.Ticker}</span>
    </div>
  );
}

function ProposalCard({ proposal: p, info, now, onOpen }: { proposal: DaoProposal; info: DaoInfo; now: number; onOpen: () => void }) {
  const phase = proposalPhase(p, now);
  const open = phase === 'active';
  const due = phase === 'awaiting-finalization';
  return (
    <Card className="group cursor-pointer transition-[border-color,transform] hover:border-primary/40 active:scale-[0.99] [@media(hover:hover)]:hover:-translate-y-0.5" onClick={onOpen}
          role="button" tabIndex={0} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(); } }}>
      <div className="space-y-4 p-5">
        <div className="flex flex-wrap items-start gap-3">
          <span className="num mt-0.5 shrink-0 rounded-lg bg-muted px-2 py-0.5 font-mono text-xs text-muted-foreground">#{p.id}</span>
          <h3 className="min-w-0 flex-1 break-words text-lg font-bold leading-snug group-hover:text-primary">{p.title}</h3>
          {p.action && <Badge variant="outline" className="gap-1"><Zap className="h-3 w-3" />Action</Badge>}
          <Badge variant={STATUS_BADGE[phase]}>{STATUS[phase]}</Badge>
        </div>
        <TallyBar p={p} />
        <Tallies p={p} info={info} />
        <div className="num flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {open
            ? <span className="inline-flex items-center gap-1 font-semibold text-foreground"><Clock className="h-3.5 w-3.5 text-coral" />{remaining(p.endsAt, now)} left</span>
            : <span>{due ? 'Ended' : 'Closed'} {when(p.closedAt ?? p.endsAt)}</span>}
          <span>{p.voters} voters</span>
          {open && <span>leaning {STATUS[daoTally(p).outcome].toLowerCase()}</span>}
        </div>
      </div>
    </Card>
  );
}

function ProposalPage({ proposal: p, snapshot, account, busy, client, run, now, onBack, onConnect, compact }: Props & {
  proposal: DaoProposal; now: number; onBack: () => void;
}) {
  const { info, stake } = snapshot;
  const [section, setSection] = useState('Proposal');
  const show = (name: string) => !compact || section === name;
  const { t, share } = standing(p);
  const phase = proposalPhase(p, now);
  const open = phase === 'active';
  const due = phase === 'awaiting-finalization';
  const link = proposalLink(p.link);
  const mine = stake.votes[p.id];
  const [side, setSide] = useState<DaoSide | ''>('');
  const units = (atoms: bigint | string) => formatUnits(atoms, info.Denomination, 2);
  const weight = voteWeight(stake, p);
  const canVote = open && account && !mine && weight > 0n;
  const breakdown: Array<[string, bigint, string]> = [
    ['Yes', t.yes, 'bg-yes'], ['No', t.no, 'bg-no'], ['No with veto', t.veto, 'bg-veto'], ['Abstain', t.abstain, 'bg-abstain'],
  ];
  const timeline: Array<[string, React.ReactNode]> = [
    ['Opened', when(p.createdAt)],
    open ? ['Ends', when(p.endsAt)] : [due ? 'Ended' : 'Closed', when(p.closedAt ?? p.endsAt)],
  ];
  if (open) timeline.push(['Time left', remaining(p.endsAt, now)], ['Leaning', STATUS[t.outcome]]);
  return (
    <div className="space-y-6">
      <Button variant="ghost" className="-ml-3" onClick={onBack}><ArrowLeft /> {info.Name}</Button>
      {compact && <ViewSelect value={section} onChange={setSection} options={['Proposal', 'Vote', 'Results', 'Discussion', 'Rules']} />}
      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
        <article className="min-w-0 space-y-6">
          {show('Proposal') && <Card data-view="Proposal" className="space-y-4 rounded-3xl p-5 sm:p-7">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={STATUS_BADGE[phase]}>{STATUS[phase]}</Badge>
              <span className="num font-mono text-xs text-muted-foreground">#{p.id}</span>
            </div>
            <h1 className="break-words text-3xl font-extrabold leading-tight sm:text-4xl">{p.title}</h1>
            <p className="num text-sm text-muted-foreground">
              by <span className="font-mono">{short(p.proposer)}</span> · {p.voters} voters
              {BigInt(p.deposit) > 0n ? ` · ${units(p.deposit)} ${info.Ticker} deposit` : ''}
            </p>
            {p.body && <p className="whitespace-pre-wrap break-words leading-relaxed">{p.body}</p>}
            {p.link && (link ? (
              <a href={link} target="_blank" rel="noreferrer noopener"
                 className="inline-flex items-center gap-1.5 break-all text-sm font-medium text-primary hover:underline">
                <ExternalLink className="h-4 w-4 shrink-0" />{p.link}
              </a>
            ) : <p className="break-all text-sm text-muted-foreground">{p.link}</p>)}
          </Card>}
          {p.action && (show('Proposal') || show('Vote')) && <ActionCard action={p.action} />}
          {show('Results') && <Card data-view="Results">
            <CardHeader className="pb-3"><CardTitle>Results</CardTitle></CardHeader>
            <CardContent className="space-y-5">
              <TallyBar p={p} />
              <Table>
                <TableBody>
                  {breakdown.map(([label, value, dot]) => (
                    <TableRow key={label}>
                      <TableHead><span className="inline-flex items-center gap-2"><i className={cn('h-2.5 w-2.5 rounded-full', dot)} />{label}</span></TableHead>
                      <TableCell className="num text-right font-semibold">{units(value)} {info.Ticker}</TableCell>
                      <TableCell className="num w-20 text-right text-muted-foreground">{share(value).toFixed(1)}%</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              <Meters p={p} info={info} />
            </CardContent>
          </Card>}
          {show('Discussion') && <DaoChat node={client.node} room={`${client.process}:${p.id}`}
                   token={info.Token} ticker={info.Ticker} account={account} busy={busy} run={run} title="Discussion"
                   canPost={BigInt(stake.active) > 0n} onConnect={onConnect} />}
        </article>
        <aside className="space-y-6 lg:sticky lg:top-24">
          {show('Vote') && <Card data-view="Vote">
            <CardHeader className="pb-3"><CardTitle>Vote</CardTitle></CardHeader>
            <CardContent className="space-y-4">
              {mine ? (
                <div className="flex items-center gap-2 rounded-2xl bg-secondary p-3 text-sm font-medium text-secondary-foreground">
                  <ShieldCheck className="h-4 w-4" /> You voted {DAO_SIDES.find((s) => s.stored === mine)?.label}
                </div>
              ) : canVote ? (
                <form className="grid gap-3" onSubmit={(e) => {
                  e.preventDefault();
                  const chosen = DAO_SIDES.find((s) => s.side === side);
                  if (chosen && proposalPhase(p) === 'active') {
                    void run(`vote-${p.id}`, () => client.vote(p.id, chosen.side), `Voted ${chosen.label}`);
                  }
                }}>
                  <RadioGroup value={side} onValueChange={(v) => setSide(v as DaoSide)} className="grid gap-2">
                    {DAO_SIDES.map(({ side: value, label }) => (
                      <Label key={value} htmlFor={`side-${value}`}
                             className={cn('flex cursor-pointer items-center gap-3 rounded-2xl border-2 p-3 transition-colors',
                               side === value ? 'border-primary bg-secondary' : 'hover:bg-muted')}>
                        <RadioGroupItem id={`side-${value}`} value={value} />{label}
                      </Label>
                    ))}
                  </RadioGroup>
                  <p className="num text-center text-xs text-muted-foreground">Weight {units(weight)} {info.Ticker}</p>
                  <Button type="submit" size="lg" disabled={!!busy || !side}>Submit vote</Button>
                </form>
              ) : open && !account && onConnect ? (
                <Button className="w-full" onClick={onConnect}>Connect wallet to vote</Button>
              ) : (
                <p className="text-sm text-muted-foreground">
                  {!open ? 'Voting closed' : !account ? 'Connect a wallet to vote'
                    : BigInt(stake.active) > 0n ? 'Staked after this opened' : 'Stake to vote'}
                </p>
              )}
              {due && (
                <Button className="w-full" disabled={!!busy || (!account && !onConnect)}
                        onClick={account ? () => void run('finalize', () => client.finalize(), 'Proposals finalized') : onConnect}>
                  {account ? 'Finalize proposals' : 'Connect wallet to finalize'}
                </Button>
              )}
              {open && account === p.proposer && p.voters === 0 && (
                <Button variant="outline" className="w-full" disabled={!!busy}
                        onClick={() => void run('cancel', () => client.cancel(p.id), 'Cancelled')}>
                  Cancel proposal
                </Button>
              )}
            </CardContent>
          </Card>}
          {show('Rules') && <Card data-view="Rules">
            <CardHeader className="pb-2"><CardTitle>Timeline</CardTitle></CardHeader>
            <CardContent><Rows rows={timeline} /></CardContent>
          </Card>}
          {show('Rules') && <Card data-view="Rules">
            <CardHeader className="pb-2"><CardTitle>Rules</CardTitle></CardHeader>
            <CardContent>
              <Rows rows={[
                ['Quorum', `${units(t.quorum)} ${info.Ticker}`],
                ['Pass', `> ${bpsPercent(p.passBps)} yes`],
                ['Veto', p.vetoBps >= 10_000 ? 'Off' : `> ${bpsPercent(p.vetoBps)}`],
                ['Rules version', String(p.rulesVersion)],
              ]} />
            </CardContent>
          </Card>}
        </aside>
      </div>
    </div>
  );
}

function ActionCard({ action }: { action: NonNullable<DaoProposal['action']> }) {
  const tags = Object.entries(action.tags).sort(([a], [b]) => a.localeCompare(b));
  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-3 space-y-0 pb-3">
        <CardTitle className="flex items-center gap-2"><Zap className="h-5 w-5 text-primary" /> Action</CardTitle>
        <Badge variant={action.executed ? 'yes' : 'muted'} className="whitespace-normal">
          {action.executed ? `Action queued${action.executedAt ? ` ${when(action.executedAt)}` : ''}` : 'Not queued'}
        </Badge>
      </CardHeader>
      <CardContent>
        <Table>
          <TableBody>
            <TableRow><TableHead>Process</TableHead><TableCell className="break-all font-mono text-xs">{action.process}</TableCell></TableRow>
            {tags.map(([name, value]) => (
              <TableRow key={name}>
                <TableHead className="font-mono text-xs">{name}</TableHead>
                <TableCell className="break-all font-mono text-xs">{value}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}
