/**
 * The landing: one field that searches the directory or opens a pasted DAO
 * link, then the DAO lists: featured (from `yapinfo`, shown as soon as it
 * answers), every registered DAO (the Yap launchpad's buckets), and the ones
 * this browser opened. Each tile reads its own daoinfo.
 */
import { useEffect, useMemo, useState } from 'react';
import { ArrowRight, Search, Star } from 'lucide-react';
import { DaoClient, formatUnits, type DaoInfo } from '@runerealm/orderbook/client';
import { Badge, Button, Card, Input, Skeleton } from '@runerealm/orderbook/dao-ui';
import { LAUNCHPAD, loadInfo, loadListed, recent, type DaoRef } from '@/lib/directory';
import { matchesSearch, type Listed, type YapInfo } from '@/lib/launchpad';
import { short } from '@/lib/format';
import { parseDaoTarget } from '@/lib/target';

const PAGE = 12;
/** A tile's one daoinfo read is retried this many times, a little later each time. */
const TRIES = 3;

type Load<T> = T | 'loading' | 'failed';
const search = (query: string) => (r: DaoRef) => matchesSearch(query, { id: r.dao, name: r.name, ticker: r.ticker });

export function Directory({ node: current, trusted, onOpen }: {
  node: string; trusted: string[]; onOpen: (node: string, dao: string) => void;
}) {
  const [info, setInfo] = useState<Load<YapInfo | null>>(LAUNCHPAD ? 'loading' : null);
  const [listed, setListed] = useState<Load<Listed[]>>(LAUNCHPAD ? 'loading' : []);
  const [shown, setShown] = useState(PAGE);
  const [query, setQuery] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!LAUNCHPAD) return undefined;
    let live = true;
    setInfo('loading'); setListed('loading');
    loadInfo().then((value) => { if (live) setInfo(value ?? 'failed'); }, () => { if (live) setInfo('failed'); });
    return () => { live = false; };
  }, [attempt]);
  // The list once the featured tiles have asked for their stats: a child's
  // effects run before this one, so those few small reads are not queued
  // behind sixteen buckets (the node speaks HTTP/1.1, six connections a host).
  const infoDone = info !== 'loading';
  useEffect(() => {
    if (!LAUNCHPAD || !infoDone) return undefined;
    let live = true;
    loadListed().then((value) => { if (live) setListed(value); }, () => { if (live) setListed('failed'); });
    return () => { live = false; };
  }, [infoDone, attempt]);
  useEffect(() => setShown(PAGE), [query]);

  const node = LAUNCHPAD?.node ?? '';
  const featuredAll: DaoRef[] = useMemo(() => {
    const rows = Array.isArray(listed) ? new Map(listed.map((r) => [r.id, r])) : null;
    return (typeof info === 'object' && info ? info.Featured : [])
      .map((f) => ({ node, dao: f.dao, name: f.name, ticker: rows?.get(f.dao)?.ticker }));
  }, [info, listed, node]);
  const allRows: DaoRef[] = useMemo(
    () => (Array.isArray(listed) ? listed : []).filter((r) => !featuredAll.some((f) => f.dao === r.id))
      .map((r) => ({ node, dao: r.id, name: r.name, ticker: r.ticker })), [listed, featuredAll, node]);
  const featured = useMemo(() => featuredAll.filter(search(query)), [featuredAll, query]);
  const all = useMemo(() => allRows.filter(search(query)), [allRows, query]);
  // Only DAOs opened on a trusted node: a tile reads its node, and a link's node is never kept.
  const trustKey = trusted.join(' ');
  const mine = useMemo(() => recent().filter((r) => trusted.includes(r.node))
    .filter((r) => !featuredAll.some((f) => f.dao === r.dao)).filter(search(query)), [featuredAll, query, trustKey]);
  const loading = info === 'loading' || listed === 'loading';
  const failed = info === 'failed' || listed === 'failed';
  const none = !!query.trim() && !loading && featured.length + all.length + mine.length === 0;

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!query.trim()) return;
    try { const target = parseDaoTarget(query, current); onOpen(target.node, target.dao); return; } catch { /* a search */ }
    const first = featured[0] ?? all[0] ?? mine[0];
    if (first) onOpen(first.node, first.dao);
  };

  return (
    <div className="space-y-8">
      <form role="search" onSubmit={submit} className="max-w-xl">
        <div className="relative">
          <Search className="pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-muted-foreground" />
          <Input type="search" className="h-12 pl-12" placeholder="Search or paste a DAO link" aria-label="Search DAOs or paste a DAO link"
                 value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
      </form>
      {failed && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-3xl border p-4" role="alert">
          <p className="font-semibold">Directory unavailable</p>
          <Button variant="outline" onClick={() => setAttempt((n) => n + 1)}>Retry</Button>
        </div>
      )}
      {info === 'loading' ? <SkeletonSection /> : featured.length > 0 && (
        <Section title="Featured" icon={<Star className="h-4 w-4 fill-coral text-coral" />} refs={featured} onOpen={onOpen} />
      )}
      {listed === 'loading' ? <SkeletonSection /> : all.length > 0 && (
        <Section title="All DAOs" count={all.length} refs={all.slice(0, shown)} onOpen={onOpen}>
          {shown < all.length && <Button variant="outline" onClick={() => setShown(shown + PAGE)}>Show more</Button>}
        </Section>
      )}
      {mine.length > 0 && <Section title="Recently opened" refs={mine} onOpen={onOpen} />}
      {none && <p className="text-muted-foreground">No DAOs match “{query.trim()}”</p>}
    </div>
  );
}

function SkeletonSection() {
  return (
    <section className="space-y-3" role="status" aria-label="Loading DAOs">
      <Skeleton className="h-7 w-32" />
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {[0, 1, 2].map((i) => <Skeleton key={i} className="h-[12.25rem] rounded-3xl" />)}
      </div>
    </section>
  );
}

function Section({ title, count, icon, refs, onOpen, children }: {
  title: string; count?: number; icon?: React.ReactNode; refs: DaoRef[]; onOpen: (node: string, dao: string) => void;
  children?: React.ReactNode;
}) {
  return (
    <section className="space-y-3">
      <h2 className="flex items-center gap-2 text-xl font-bold">
        {icon}{title}{count !== undefined && <span className="num text-base font-semibold text-muted-foreground">{count.toLocaleString('en-US')}</span>}
      </h2>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {refs.map((ref) => <Tile key={ref.dao} entry={ref} onOpen={() => onOpen(ref.node, ref.dao)} />)}
      </div>
      {children}
    </section>
  );
}

function Tile({ entry, onOpen }: { entry: DaoRef; onOpen: () => void }) {
  const [info, setInfo] = useState<DaoInfo | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    let timer = 0;
    const read = (attempt: number) => new DaoClient({ node: entry.node, process: entry.dao }).info()
      .then((value) => { if (live) setInfo(value); })
      .catch(() => {
        if (!live) return;
        if (attempt + 1 < TRIES) timer = window.setTimeout(() => void read(attempt + 1), 2_000 * 2 ** attempt);
        else setFailed(true);
      });
    void read(0);
    return () => { live = false; window.clearTimeout(timer); };
  }, [entry.node, entry.dao]);
  const host = entry.node !== LAUNCHPAD?.node ? ` · ${entry.node.replace(/^https?:\/\//, '')}` : '';
  return (
    <Card role="button" tabIndex={0} onClick={onOpen}
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(); } }}
          className="group min-w-0 cursor-pointer space-y-4 rounded-3xl p-5 transition-[border-color,transform] hover:border-primary/40 active:scale-[0.99] [@media(hover:hover)]:hover:-translate-y-0.5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="truncate font-display text-lg font-bold group-hover:text-primary">
            {info?.Name ?? entry.name ?? short(entry.dao)}
          </div>
          <div className="num truncate font-mono text-xs text-muted-foreground">{short(entry.dao)}{host}</div>
        </div>
        {info && info.OpenProposals > 0 && <Badge variant="live">{info.OpenProposals} open</Badge>}
        {failed && <Badge variant="muted">Unavailable</Badge>}
      </div>
      {info || failed ? (
        <div className="grid grid-cols-2 gap-2">
          <Mini label="Staked" value={info ? `${formatUnits(info.TotalStaked, info.Denomination, 2)} ${info.Ticker}` : '—'} />
          <Mini label="Stakers" value={info ? String(info.Stakers) : '—'} />
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-2"><Skeleton className="h-14 rounded-2xl" /><Skeleton className="h-14 rounded-2xl" /></div>
      )}
      <div className="flex items-center gap-1 text-sm font-semibold text-primary">Open <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-0.5" /></div>
    </Card>
  );
}

function Mini({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 rounded-2xl bg-muted/60 p-2.5">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="num truncate font-display font-bold">{value}</div>
    </div>
  );
}
