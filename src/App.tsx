/**
 * The default stake-dao/1 interface (DAO.md): pointed at any DAO by
 * `?node=<url>&dao=<process id>`. Stake, propose and vote; there is no
 * wallet admin (rules change only by a passed self-proposal).
 */
import { useEffect, useId, useRef, useState } from 'react';
import { toast } from 'sonner';
import { lunarAction, withLunarLink } from '../packages/sdk/src/lunar';
import { ArrowRight, LayoutGrid, Plus, Search, Settings } from 'lucide-react';
import type { DaoSnapshot } from '@runerealm/orderbook/client';
import {
  Badge, Button, DaoPage, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
  Input, Label, Skeleton, type Run,
} from '@runerealm/orderbook/dao-ui';
import { ThemeToggle, Wordmark } from '@/components/brand';
import { useWallet, WalletButton } from '@runerealm/orderbook/wallet-ui';
import { LAUNCHPAD, loadRegistered, remember } from '@/lib/directory';
import { ID, message } from '@/lib/format';
import {
  DEFAULT_NODE, hostOf, NODE_KEY, normalizeNode, parseDaoTarget, savedNode, targetFromSearch, trustedNodes,
} from '@/lib/target';
import { Create } from './Create';
import { Directory } from './Directory';

/** The node the launchpad and its DAOs live on, unless the build names another. */
const HOME_NODE = import.meta.env.VITE_DAO_NODE || LAUNCHPAD?.node || DEFAULT_NODE;

/** The node set in Settings (or the build's): where a page without a DAO, a bare id and the wordmark go. */
const base = () => savedNode(HOME_NODE);
/** Nodes trusted without asking: the one set in Settings, the build's and the launchpad's. */
const trusted = () => trustedNodes(base(), HOME_NODE, LAUNCHPAD?.node, DEFAULT_NODE);
/** Link nodes the user said yes to, for this page load only; never stored. */
const accepted = new Set<string>();
const allowed = (node: string) => trusted().includes(node) || accepted.has(node);

type Ask = { node: string; dao: string } | null;

function useTarget() {
  const read = () => {
    const target = targetFromSearch(window.location.search, base(), allowed);
    return { node: target.node, dao: target.dao, ask: (target.ask ? { node: target.ask, dao: target.dao } : null) as Ask };
  };
  const [{ node, dao, ask }, setTarget] = useState(read);
  useEffect(() => {
    const onPop = () => setTarget(read());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  /** A node no one trusted is asked about first; a page without a DAO is always on `base()`. */
  const apply = (nextNode: string, nextDao: string, creating = false) => {
    const to = nextDao ? nextNode : base();
    if (nextDao && !allowed(to)) { setTarget((t) => ({ ...t, ask: { node: to, dao: nextDao } })); return; }
    setTarget({ node: to, dao: nextDao, ask: null });
    const url = new URL(window.location.href);
    if (creating) url.searchParams.set('view', 'create'); else url.searchParams.delete('view');
    if (!nextDao || nextDao !== url.searchParams.get('dao')) url.searchParams.delete('p');
    if (nextDao || to !== DEFAULT_NODE) url.searchParams.set('node', to); else url.searchParams.delete('node');
    if (nextDao) url.searchParams.set('dao', nextDao); else url.searchParams.delete('dao');
    if (url.href !== window.location.href) window.history.pushState(null, '', url);
  };
  const answer = (yes: boolean) => {
    if (!ask) return;
    if (yes) accepted.add(ask.node);
    apply(yes ? ask.node : base(), ask.dao);
  };
  return { node, dao, ask, apply, answer };
}

/** Whether the launchpad lists `dao`; null while it is read. */
function useRegistered(dao: string | null) {
  const [known, setKnown] = useState<{ dao: string; listed: boolean } | null>(null);
  useEffect(() => {
    if (!dao) return undefined;
    let live = true;
    void loadRegistered(dao).then((listed) => { if (live) setKnown({ dao, listed }); });
    return () => { live = false; };
  }, [dao]);
  return dao && known?.dao === dao ? known.listed : null;
}

export default function App() {
  const target = useTarget();
  const valid = /^https?:\/\//.test(target.node) && ID.test(target.dao);
  const listed = useRegistered(valid ? target.dao : null);
  const nodeTrusted = trusted().includes(target.node);
  const wallet = useWallet();
  const account = wallet.account('ao')?.address ?? null;
  const creating = new URLSearchParams(window.location.search).get('view') === 'create';
  const [opening, setOpening] = useState(false);
  const [settings, setSettings] = useState(false);

  useEffect(() => {
    const onPop = () => { setOpening(false); setSettings(false); wallet.close(); };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [wallet.close]);

  const named = useRef('');
  const onSnapshot = ({ info }: DaoSnapshot) => {
    const key = `${target.node} ${target.dao} ${info.Name}`;
    if (nodeTrusted && info.Name && named.current !== key) { named.current = key; remember({ node: target.node, dao: target.dao, name: info.Name, ticker: info.Ticker }); }
  };

  const run: Run = async (_label, action, done) => {
    const id = toast.loading('Sending…');
    try { const { link } = await withLunarLink(action); toast.success(done, { id, action: lunarAction(link) }); return true; }
    catch (reason) { toast.error(message(reason), { id }); return false; }
  };
  const open = (node: string, dao: string) => { setOpening(false); target.apply(node, dao); };

  return (
    <div className="min-h-dvh">
      <header className="sticky top-0 z-40 border-b bg-background/80 backdrop-blur">
        <div className="mx-auto flex h-16 max-w-6xl items-center gap-2 px-4">
          <Wordmark onClick={() => target.apply(target.node, '')} />
          {valid && !target.ask && !nodeTrusted && (
            <Badge variant="outline" className="min-w-0 max-w-[40vw] font-mono"><span className="truncate">Node: {hostOf(target.node)}</span></Badge>
          )}
          <div className="ml-auto flex items-center gap-1.5 sm:gap-2">
            {(valid || creating) && <Button variant="ghost" size="icon" onClick={() => setOpening(true)} aria-label="Open a DAO"><Search /></Button>}
            <Button variant="outline" className="h-10 w-10 px-0 sm:w-auto sm:px-4 [&_svg]:text-coral"
                    aria-label={creating ? 'DAO directory' : 'New DAO'}
                    onClick={() => target.apply(target.node, '', !creating)}>
              {creating ? <LayoutGrid /> : <Plus />}<span className="hidden sm:inline">{creating ? 'DAO directory' : 'New DAO'}</span>
            </Button>
            <Button variant="ghost" size="icon" onClick={() => setSettings(true)} aria-label="Settings"><Settings /></Button>
            <WalletButton chains={['ao']} />
          </div>
        </div>
      </header>

      <Dialog open={opening} onOpenChange={setOpening}>
        <DialogContent>
          <DialogHeader><DialogTitle>Open a DAO</DialogTitle></DialogHeader>
          <TargetForm node={base()} dao={target.dao} onApply={open} />
        </DialogContent>
      </Dialog>

      <Dialog open={!!target.ask} onOpenChange={(isOpen) => { if (!isOpen) target.answer(false); }}>
        <DialogContent>
          <DialogHeader><DialogTitle>Untrusted node</DialogTitle></DialogHeader>
          <p className="break-all font-mono text-sm">{target.ask && hostOf(target.ask.node)}</p>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => target.answer(false)}>Use default node</Button>
            <Button onClick={() => target.answer(true)}>Use this node</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={settings} onOpenChange={setSettings}>
        <DialogContent>
          <DialogHeader><DialogTitle>Settings</DialogTitle></DialogHeader>
          <NodeSettings node={base()} onApply={(node) => {
            try { localStorage.setItem(NODE_KEY, node); }
            catch { toast.error('Node changed for this session. Browser storage is unavailable.'); }
            target.apply(node, target.dao, creating); setSettings(false);
          }} />
          <div className="flex items-center justify-between border-t pt-4"><Label>Theme</Label><ThemeToggle /></div>
        </DialogContent>
      </Dialog>

      <main className="mx-auto max-w-6xl px-4 py-6 sm:py-10">
        {target.ask ? null : creating ? (
          <Create node={base()} account={account} onConnect={() => wallet.open('ao')} onCreated={open} />
        ) : !valid ? (
          <Landing node={base()} trusted={trusted()} onApply={open} />
        ) : listed === null ? (
          <Skeleton className="h-40 w-full rounded-3xl" />
        ) : (
          <DaoPage node={target.node} process={target.dao} trusted={trusted()} unverified={!listed}
                   account={account} run={run} onConnect={() => wallet.open('ao')} onSnapshot={onSnapshot} />
        )}
      </main>
    </div>
  );
}

function TargetForm({ node, dao, onApply }: { node: string; dao: string; onApply: (node: string, dao: string) => void }) {
  const inputId = useId();
  const [d, setD] = useState(dao);
  const [error, setError] = useState('');
  return (
    <form className="grid gap-4" onSubmit={(event) => {
      event.preventDefault();
      try { const target = parseDaoTarget(d, node); onApply(target.node, target.dao); }
      catch (reason) { setError(message(reason)); }
    }}>
      <div className="grid gap-2">
        <Label htmlFor={inputId}>DAO link or process ID</Label>
        <Input id={inputId} className="font-mono" placeholder="Paste a DAO link or ID" value={d}
               onChange={(e) => { setD(e.target.value); setError(''); }} />
      </div>
      {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
      <Button type="submit" size="lg">Open <ArrowRight /></Button>
    </form>
  );
}

function NodeSettings({ node, onApply }: { node: string; onApply: (node: string) => void }) {
  const [value, setValue] = useState(node);
  const [error, setError] = useState('');
  return (
    <form className="grid gap-4" onSubmit={(event) => {
      event.preventDefault();
      try { onApply(normalizeNode(value)); } catch (reason) { setError(message(reason)); }
    }}>
      <div className="grid gap-2">
        <Label htmlFor="settings-node">Node URL</Label>
        <Input id="settings-node" type="url" value={value} placeholder={HOME_NODE}
               onChange={(event) => { setValue(event.target.value); setError(''); }} />
      </div>
      {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
      <div className="flex gap-2">
        <Button type="button" variant="outline" onClick={() => { setValue(HOME_NODE); setError(''); }}>Use default</Button>
        <Button type="submit" className="ml-auto">Save</Button>
      </div>
    </form>
  );
}

function Landing(props: { node: string; trusted: string[]; onApply: (node: string, dao: string) => void }) {
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-bold">DAO directory</h1>
      <Directory node={props.node} trusted={props.trusted} onOpen={props.onApply} />
    </div>
  );
}
