/**
 * The default stake-dao/1 interface (DAO.md): pointed at any DAO by
 * `?node=<url>&dao=<process id>`. Stake, propose and vote; there is no
 * wallet admin (rules change only by a passed self-proposal).
 */
import { useEffect, useId, useRef, useState } from 'react';
import { toast } from 'sonner';
import { ArrowRight, LayoutGrid, Plus, Search, Settings } from 'lucide-react';
import type { DaoSnapshot } from '@runerealm/orderbook/client';
import {
  Button, DaoPage, Dialog, DialogContent, DialogHeader, DialogTitle,
  Input, Label, type Run,
} from '@runerealm/orderbook/dao-ui';
import { ThemeToggle, Wordmark } from '@/components/brand';
import { useWallet, WalletButton } from '@runerealm/orderbook/wallet-ui';
import { LAUNCHPAD, remember } from '@/lib/directory';
import { ID, message } from '@/lib/format';
import { DEFAULT_NODE, NODE_KEY, normalizeNode, parseDaoTarget, savedNode, targetFromSearch } from '@/lib/target';
import { Create } from './Create';
import { Directory } from './Directory';

/** The node the launchpad and its DAOs live on, unless the build names another. */
const HOME_NODE = import.meta.env.VITE_DAO_NODE || LAUNCHPAD?.node || DEFAULT_NODE;

function useTarget() {
  const read = () => targetFromSearch(window.location.search, savedNode(HOME_NODE));
  const [{ node, dao }, setTarget] = useState(read);
  useEffect(() => {
    const onPop = () => setTarget(read());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const apply = (nextNode: string, nextDao: string, creating = false) => {
    setTarget({ node: nextNode, dao: nextDao });
    const url = new URL(window.location.href);
    if (creating) url.searchParams.set('view', 'create'); else url.searchParams.delete('view');
    if (!nextDao || nextNode !== node || nextDao !== dao) url.searchParams.delete('p');
    if (nextDao || nextNode !== DEFAULT_NODE) url.searchParams.set('node', nextNode); else url.searchParams.delete('node');
    if (nextDao) url.searchParams.set('dao', nextDao); else url.searchParams.delete('dao');
    if (url.href !== window.location.href) window.history.pushState(null, '', url);
  };
  return { node, dao, apply };
}

export default function App() {
  const target = useTarget();
  const valid = /^https?:\/\//.test(target.node) && ID.test(target.dao);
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
    if (info.Name && named.current !== key) { named.current = key; remember({ node: target.node, dao: target.dao, name: info.Name, ticker: info.Ticker }); }
  };

  const run: Run = async (_label, action, done) => {
    const id = toast.loading('Sending…');
    try { await action(); toast.success(done, { id }); return true; }
    catch (reason) { toast.error(message(reason), { id }); return false; }
  };
  const open = (node: string, dao: string) => { setOpening(false); target.apply(node, dao); };

  return (
    <div className="min-h-dvh">
      <header className="sticky top-0 z-40 border-b bg-background/80 backdrop-blur">
        <div className="mx-auto flex h-16 max-w-6xl items-center gap-2 px-4">
          <Wordmark onClick={() => target.apply(target.node, '')} />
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
          <TargetForm node={target.node} dao={target.dao} onApply={open} />
        </DialogContent>
      </Dialog>

      <Dialog open={settings} onOpenChange={setSettings}>
        <DialogContent>
          <DialogHeader><DialogTitle>Settings</DialogTitle></DialogHeader>
          <NodeSettings node={target.node} onApply={(node) => {
            try { localStorage.setItem(NODE_KEY, node); }
            catch { toast.error('Node changed for this session. Browser storage is unavailable.'); }
            target.apply(node, target.dao, creating); setSettings(false);
          }} />
          <div className="flex items-center justify-between border-t pt-4"><Label>Theme</Label><ThemeToggle /></div>
        </DialogContent>
      </Dialog>

      <main className="mx-auto max-w-6xl px-4 py-6 sm:py-10">
        {creating ? (
          <Create node={target.node} account={account} onConnect={() => wallet.open('ao')} onCreated={open} />
        ) : !valid ? (
          <Landing node={target.node} onApply={open} />
        ) : (
          <DaoPage node={target.node} process={target.dao} account={account} run={run} onConnect={() => wallet.open('ao')} onSnapshot={onSnapshot} />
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

function Landing(props: { node: string; onApply: (node: string, dao: string) => void }) {
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-bold">DAO directory</h1>
      <Directory node={props.node} onOpen={props.onApply} />
    </div>
  );
}
