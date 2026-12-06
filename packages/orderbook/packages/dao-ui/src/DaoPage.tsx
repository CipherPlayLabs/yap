/**
 * The whole DAO page for one stake-dao/1 process: reads its published state,
 * renders every Yap DAO feature, and refreshes after each action. The host owns
 * the wallet and how an action is reported; the look comes from `theme`.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { DaoClient, type DaoSnapshot } from '@runerealm/orderbook-client';
import { createAoClient } from '@runerealm/ao/client';
import { track } from '@paralith/analytics';
import { Card } from './ui/card';
import { Button } from './ui/button';
import { Skeleton } from './ui/skeleton';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog';
import { message } from './lib/format';
import { cn } from './lib/utils';
import { readSession } from './lib/read-session';
import { watchDao } from './lib/live';
import { computeNode } from './lib/compute-node';
import { ASKED, CHECKED, sameProposal, tokenFacts, trustUnits, type TokenFacts } from './lib/verify';
import { DaoScope, type DaoTheme } from './theme';
import { Dao, type Run } from './Dao';

export interface DaoPageProps {
  /** HyperBEAM node URL. */
  node: string;
  /** Nodes trusted to locate the DAO and to check what a write signs. Defaults to `[node]`. */
  trusted?: string[];
  /** Not on the host's list of DAOs: marked so, and Stake, Vote and Propose ask first. */
  unverified?: boolean;
  /** The DAO's process id. */
  process: string;
  /** The connected wallet address, or null. */
  account: string | null;
  /** Runs one signed action and reports it (toast, notice line); resolves true on success. */
  run: Run;
  theme?: DaoTheme;
  compact?: boolean;
  /** Opens the host's wallet picker; shown when no wallet is connected. */
  onConnect?: () => void;
  /** Called with every snapshot read. */
  onSnapshot?: (snapshot: DaoSnapshot) => void;
  /** Extra controls in the DAO header. */
  actions?: ReactNode;
}

export function DaoPage(props: DaoPageProps) {
  // Read from the node that computes the DAO, as a trusted node says; a trusted
  // `node` stands unless it is behind it. Writes go through a vouched node.
  const trusted = props.trusted?.length ? props.trusted : [props.node];
  const [resolved, setResolved] = useState<{ from: string; node: string; writes: string } | null>(null);
  const from = JSON.stringify([props.node, props.process, trusted]);
  useEffect(() => {
    let live = true;
    void computeNode(props.node, props.process, trusted).then(({ node, vouched }) => {
      if (live) setResolved({ from, node, writes: vouched ? node : trusted[0] });
    });
    return () => { live = false; };
  }, [from]);
  if (resolved?.from !== from) return <DaoScope theme={props.theme}><DaoSkeleton /></DaoScope>;
  return <DaoSession key={JSON.stringify([resolved.node, resolved.writes, props.process, props.account])} {...props}
                     node={resolved.node} writes={resolved.writes} />;
}

type Checked = { snapshot: DaoSnapshot; problem: string };

function DaoSession({ node, writes, process, account, run, theme, compact, onConnect, onSnapshot, actions, unverified }:
  DaoPageProps & { writes: string }) {
  const client = useMemo(() => new DaoClient({ node, process }), [node, process]);
  // Every write is signed from what this node says, and sent to it.
  const writer = useMemo(() => (writes === node ? client : new DaoClient({ node: writes, process })), [client, writes]);
  const [snapshot, setSnapshot] = useState<DaoSnapshot | null>(null);
  const [problem, setProblem] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [asking, setAsking] = useState<((ok: boolean) => void) | null>(null);
  const acknowledged = useRef(false);
  const reading = useRef<ReturnType<typeof readSession<Checked>> | null>(null);
  const running = useRef(false);
  const tokens = useRef(new Map<string, TokenFacts>());
  const seen = useRef(onSnapshot);
  seen.current = onSnapshot;

  const refresh = useCallback(() => reading.current?.refresh() ?? Promise.resolve(), []);
  useEffect(() => {
    // The token's own decimals and ticker, from the node writes go to; kept once known.
    const facts = async (token: string) => {
      const known = tokens.current.get(token);
      if (known) return known;
      const read = tokenFacts(await createAoClient({ node: writes, process: token }).readJSON<unknown>('tokeninfo').catch(() => null));
      if (read.decimals !== null) tokens.current.set(token, read);
      return read;
    };
    const session = readSession(async () => {
      const next = await client.snapshot(account);
      return trustUnits(next, await facts(next.info.Token));
    }, (next) => {
      setSnapshot(next.snapshot); setProblem(next.problem); setError(''); seen.current?.(next.snapshot);
    }, (reason) => setError(message(reason)));
    reading.current = session;
    void session.refresh();
    const stop = watchDao(client.node, client.process,() => session.refresh());
    return () => { session.dispose(); reading.current = null; stop(); };
  }, [client, account, writes]);

  /** Refuses a write whose DAO token or proposal a trusted node does not show as this page does. */
  const check = async (label: string) => {
    if (!snapshot || !CHECKED.test(label)) return;
    const fresh = await writer.info().catch(() => null);
    if (!fresh || fresh.Token !== snapshot.info.Token) throw new Error('Could not verify this DAO');
    if (!label.startsWith('vote-')) return;
    const id = label.slice('vote-'.length);
    const shown = snapshot.proposals.find((p) => p.id === id);
    const trustedCopy = (await writer.proposals().catch(() => [])).find((p) => p.id === id);
    if (!sameProposal(shown, trustedCopy)) throw new Error('Could not verify this proposal');
  };

  const tracked: Run = async (label, action, done) => {
    if (error || running.current) return false;
    if (unverified && !acknowledged.current && ASKED.test(label)) {
      const ok = await new Promise<boolean>((resolve) => setAsking(() => resolve));
      setAsking(null);
      if (!ok) return false;
      acknowledged.current = true;
    }
    running.current = true;
    setBusy(label);
    try {
      const ok = await run(label, async () => { await check(label); return action(); }, done);
      if (ok) track('dao_action', { action: label.replace(/-.*$/, '') });
      return ok;
    } finally {
      await refresh();
      running.current = false; setBusy('');
    }
  };

  return (
    <DaoScope theme={theme}>
      {snapshot && error && <ErrorCard title="DAO data may be out of date" onRetry={() => void refresh()} className="mb-6" />}
      {snapshot ? (
        <Dao compact={compact} snapshot={snapshot} account={account} busy={busy || (error ? 'stale' : '')} client={writer} run={tracked}
             onConnect={onConnect} actions={actions} unverified={unverified} blocked={problem} />
      ) : error ? (
        // The client's text names transport and published keys; the card says only what failed.
        <ErrorCard title={/no daoinfo/i.test(error) ? 'Not deployed yet' : 'Couldn’t load this DAO'} onRetry={() => void refresh()} />
      ) : <DaoSkeleton />}
      <Dialog open={!!asking} onOpenChange={(open) => { if (!open) asking?.(false); }}>
        <DialogContent>
          <DialogHeader><DialogTitle>Unverified DAO</DialogTitle></DialogHeader>
          <p className="break-all font-mono text-sm text-muted-foreground">{process}</p>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => asking?.(false)}>Cancel</Button>
            <Button onClick={() => asking?.(true)}>Continue</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </DaoScope>
  );
}

function ErrorCard({ title, onRetry, className }: { title: string; onRetry: () => void; className?: string }) {
  return (
    <Card className={cn('flex flex-wrap items-center justify-between gap-3 border-destructive/40 p-4', className)} role="alert">
      <p className="min-w-0 flex-1 font-semibold">{title}</p>
      <Button variant="outline" onClick={onRetry}>Retry</Button>
    </Card>
  );
}

function DaoSkeleton() {
  return (
    <div className="space-y-6" role="status" aria-label="Loading">
      <Skeleton className="h-40 w-full rounded-3xl" />
      <div className="grid gap-6 lg:grid-cols-[360px_1fr]">
        <div className="space-y-6"><Skeleton className="h-72 rounded-2xl" /><Skeleton className="h-64 rounded-2xl" /></div>
        <div className="space-y-4"><Skeleton className="h-10 w-48" /><Skeleton className="h-36 rounded-2xl" /><Skeleton className="h-36 rounded-2xl" /></div>
      </div>
    </div>
  );
}
