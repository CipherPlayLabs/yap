/**
 * The whole DAO page for one stake-dao/1 process: reads its published state,
 * renders every Yap DAO feature, and refreshes after each action. The host owns
 * the wallet and how an action is reported; the look comes from `theme`.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { DaoClient, type DaoSnapshot } from '@runerealm/orderbook-client';
import { track } from '@paralith/analytics';
import { Card } from './ui/card';
import { Button } from './ui/button';
import { Skeleton } from './ui/skeleton';
import { message } from './lib/format';
import { cn } from './lib/utils';
import { readSession } from './lib/read-session';
import { watchDao } from './lib/live';
import { computeNode } from './lib/compute-node';
import { DaoScope, type DaoTheme } from './theme';
import { Dao, type Run } from './Dao';

export interface DaoPageProps {
  /** HyperBEAM node URL. */
  node: string;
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
  // Read from the node that computes the DAO; `node` stands unless it is behind it.
  const [resolved, setResolved] = useState<{ from: string; node: string } | null>(null);
  const from = `${props.node} ${props.process}`;
  useEffect(() => {
    let live = true;
    void computeNode(props.node, props.process).then((node) => { if (live) setResolved({ from, node }); });
    return () => { live = false; };
  }, [from]);
  if (resolved?.from !== from) return <DaoScope theme={props.theme}><DaoSkeleton /></DaoScope>;
  return <DaoSession key={JSON.stringify([resolved.node, props.process, props.account])} {...props} node={resolved.node} />;
}

function DaoSession({ node, process, account, run, theme, compact, onConnect, onSnapshot, actions }: DaoPageProps) {
  const client = useMemo(() => new DaoClient({ node, process }), [node, process]);
  const [snapshot, setSnapshot] = useState<DaoSnapshot | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const reading = useRef<ReturnType<typeof readSession<DaoSnapshot>> | null>(null);
  const running = useRef(false);
  const seen = useRef(onSnapshot);
  seen.current = onSnapshot;

  const refresh = useCallback(() => reading.current?.refresh() ?? Promise.resolve(), []);
  useEffect(() => {
    const session = readSession(() => client.snapshot(account), (next) => {
      setSnapshot(next); setError(''); seen.current?.(next);
    }, (reason) => setError(message(reason)));
    reading.current = session;
    void session.refresh();
    const stop = watchDao(client.node, client.process,() => session.refresh());
    return () => { session.dispose(); reading.current = null; stop(); };
  }, [client, account]);

  const tracked: Run = async (label, action, done) => {
    if (error || running.current) return false;
    running.current = true;
    setBusy(label);
    try {
      const ok = await run(label, action, done);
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
        <Dao compact={compact} snapshot={snapshot} account={account} busy={busy || (error ? 'stale' : '')} client={client} run={tracked}
             onConnect={onConnect} actions={actions} />
      ) : error ? (
        // The client's text names transport and published keys; the card says only what failed.
        <ErrorCard title={/no daoinfo/i.test(error) ? 'Not deployed yet' : 'Couldn’t load this DAO'} onRetry={() => void refresh()} />
      ) : <DaoSkeleton />}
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
