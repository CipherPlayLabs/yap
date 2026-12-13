/**
 * Spawn a new stake-dao/1 DAO from the browser, in three steps: the token
 * (looked up from its published `tokeninfo`), the rules, then a review. The id
 * is ground to start with "yap" (any case) with a throwaway key. There is no
 * wallet admin: the DAO changes its own rules by a passed proposal. The token
 * must publish sequenced transfers, because a payout may be resent.
 *
 * The module carries one `-- nonce:` line, so no two spawns are byte-identical,
 * and the connected wallet then sends the Yap launchpad `Register`: the
 * launchpad checks the spawn on-chain and lists it. It is spawned on the
 * launchpad's node, whose scheduler the launchpad requires.
 *
 * The throwaway key pays for the spawn (and the DAO's outbox). On a node that
 * enforces gas, the wallet first deposits the spawn's cost for that key,
 * before the key signs anything.
 */
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { lunarAction, withLunarLink } from '../packages/sdk/src/lunar';
import { ArrowLeft, ArrowRight, Check, Loader2, Sparkles } from 'lucide-react';
import { createAoClient } from '@runerealm/ao/client';
import daoPrefix from './generated/dao.prefix.lua?raw';
import daoSuffix from './generated/dao.suffix.lua?raw';
import { standaloneModule } from '@runerealm/orderbook/standalone';
import { spawnVanity, throwawayKey } from '@runerealm/ao/spawn';
import { fundLaunchGas, LaunchGasFundsError, planLaunchGas } from '@runerealm/ao/gas';
import { formatUnits } from '@runerealm/orderbook/client';
import {
  Button, Card, CardContent, CardHeader, CardTitle, Input, Label, Table, TableBody, TableCell, TableHead, TableRow,
} from '@runerealm/orderbook/dao-ui';
import { ID, message, short } from '@/lib/format';
import { assertSequenced, createTags, ruleTags, tokenTags, type CreateFields } from '@/lib/create';
import { LAUNCHPAD } from '@/lib/directory';
import { PUSD_URL, registerTags, withNonce } from '@/lib/launchpad';
import { normalizeNode } from '@/lib/target';
import { cn } from '@/lib/utils';
import { track } from '@paralith/analytics';

/** scripts/deploy-plan.mjs DAO_DEVICE (scripts/yap.test.mjs keeps them equal). */
const DAO_DEVICE = 'lua-patch@1.0';

const STEPS = ['Token', 'Rules', 'Review'];

interface Props { node: string; account: string | null; onConnect: () => void; onCreated: (node: string, dao: string) => void }

interface TokenInfo { Name?: string; Ticker?: string; Denomination?: string | number; ProcessTransferProtocol?: string }
type Lookup = { state: 'idle' | 'loading' | 'found' | 'missing'; name?: string; info?: TokenInfo };

export function Create({ node, account, onConnect, onCreated }: Props) {
  const [f, setF] = useState<CreateFields>({
    token: '', name: '', ticker: '', denomination: '6',
    threshold: '0', deposit: '0', votingDays: '7', quorum: '10', pass: '50', unstakeDays: '14', maxActive: '20',
  });
  const [step, setStep] = useState(0);
  const [lookup, setLookup] = useState<Lookup>({ state: 'idle' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [unlisted, setUnlisted] = useState<{ node: string; dao: string } | null>(null);
  // A DAO must be on the launchpad's scheduler to be listed, and its token beside it.
  const home = LAUNCHPAD?.node ?? node;
  const set = (key: keyof CreateFields) => (e: React.ChangeEvent<HTMLInputElement>) => {
    setF({ ...f, [key]: e.target.value }); setError('');
  };

  // Fill name, ticker and decimals from the token's own published info.
  useEffect(() => {
    const token = f.token.trim();
    if (!ID.test(token)) { setLookup({ state: 'idle' }); return; }
    let live = true;
    setLookup({ state: 'loading' });
    createAoClient({ node: home, process: token }).readJSON<TokenInfo>('tokeninfo')
      .then((info) => {
        if (!live) return;
        if (!info?.Ticker) { setLookup({ state: 'missing' }); return; }
        setLookup({ state: 'found', name: info.Name ?? info.Ticker, info });
        setF((prev) => ({
          ...prev,
          name: prev.name || `${info.Name ?? info.Ticker!} DAO`,
          ticker: info.Ticker!,
          denomination: info.Denomination != null ? String(info.Denomination) : prev.denomination,
        }));
      })
      .catch(() => { if (live) setLookup({ state: 'missing' }); });
    return () => { live = false; };
  }, [home, f.token]);

  const name = f.name.trim();

  /** List a spawned DAO on the launchpad; throws the launchpad's own refusal. */
  const register = async (dao: string) => {
    if (!LAUNCHPAD) return undefined;
    const launchpad = LAUNCHPAD;
    const { value: reply, link } = await withLunarLink(() => createAoClient({ node: launchpad.node, process: launchpad.launchpad })
      .send<{ error?: string }>(registerTags(dao)));
    if (reply?.error) throw new Error(reply.error);
    return link;
  };

  const submit = async () => {
    let tags: ReturnType<typeof createTags>;
    let target: string;
    try {
      assertSequenced(lookup.info);
      tags = createTags(f);
      target = normalizeNode(home);
    } catch (reason) { setError(message(reason)); return; }
    setBusy(true); setError('');
    const id = toast.loading('Creating DAO…');
    try {
      // A DAO spawn is the key's only signature; the DAO sends nothing at spawn or on Register.
      const key = await throwawayKey();
      const gas = await planLaunchGas({ node: target, payer: key.address, spawns: 1 });
      if (gas) {
        toast.loading(`Gas · ${formatUnits(gas.amount, gas.decimals)} ${gas.symbol}`, { id });
        await fundLaunchGas(gas);
        toast.loading('Creating DAO…', { id });
      }
      const made = await spawnVanity({
        node: target, executionDevice: DAO_DEVICE, tags, prefix: 'yap', ignoreCase: true, key,
        // The shared DAO module: no definition inside (the DAO reads its own
        // spawn message), so every DAO runs the reference's bytes plus a nonce.
        lua: ({ scheduler }) => withNonce(standaloneModule({ prefix: daoPrefix, suffix: daoSuffix },
          { owner: scheduler, scheduler, definition: {} })),
      });
      toast.loading('Listing DAO…', { id });
      let link;
      try { link = await register(made.id); } catch (reason) {
        setUnlisted({ node: target, dao: made.id });
        throw new Error(`DAO created but not listed: ${message(reason)}`);
      }
      toast.success('DAO created', { id, action: lunarAction(link) });
      track('dao_created', { dao: made.id });
      onCreated(target, made.id);
    } catch (reason) {
      if (reason instanceof LaunchGasFundsError) {
        const { amount, decimals, symbol } = reason.plan;
        const text = `Not enough ${symbol} for gas: ${formatUnits(amount, decimals)} ${symbol}`;
        setError(text);
        toast.error(text, { id, action: { label: `Get ${symbol}`, onClick: () => window.open(PUSD_URL, '_blank', 'noopener') } });
        return;
      }
      setError(message(reason));
      toast.error(message(reason), { id });
    } finally {
      setBusy(false);
    }
  };

  const retry = async () => {
    if (!unlisted) return;
    setBusy(true); setError('');
    const id = toast.loading('Listing DAO…');
    try {
      const link = await register(unlisted.dao);
      toast.success('DAO listed', { id, action: lunarAction(link) });
      onCreated(unlisted.node, unlisted.dao);
    } catch (reason) {
      setError(`DAO created but not listed: ${message(reason)}`);
      toast.error(message(reason), { id });
    } finally {
      setBusy(false);
    }
  };

  const review: Array<[string, React.ReactNode]> = [
    ['Name', name],
    ['Token', <span className="font-mono">{short(f.token.trim())}</span>],
    ['Ticker', `${f.ticker} · ${f.denomination} decimals`],
    ['Stake to propose', `${f.threshold} ${f.ticker}`],
    ['Proposal deposit', `${f.deposit} ${f.ticker}`],
    ['Voting period', `${f.votingDays} days`],
    ['Quorum', `${f.quorum}%`],
    ['Pass', `> ${f.pass}% yes`],
    ['Unstake delay', `${f.unstakeDays} days`],
    ['Max open proposals', f.maxActive],
  ];

  return (
    <div className="mx-auto max-w-2xl">
      <Card className="rounded-3xl">
        <CardHeader className="space-y-5">
          <CardTitle className="text-3xl font-extrabold">New DAO</CardTitle>
          <ol className="flex items-center gap-2">
            {STEPS.map((label, i) => (
              <li key={label} className="flex flex-1 items-center gap-2 last:flex-none">
                <button type="button" disabled={i > step || busy} onClick={() => setStep(i)}
                        aria-label={label} aria-current={i === step ? 'step' : undefined}
                        className={cn('grid h-8 w-8 shrink-0 place-items-center rounded-full text-sm font-bold transition-colors',
                          i < step ? 'bg-yes text-white' : i === step ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground')}>
                  {i < step ? <Check className="h-4 w-4" /> : i + 1}
                </button>
                <span className={cn('text-sm font-semibold', i !== step && 'hidden text-muted-foreground sm:inline')}>{label}</span>
                {i < STEPS.length - 1 && <span className="h-px flex-1 bg-border" />}
              </li>
            ))}
          </ol>
        </CardHeader>
        <CardContent>
          <form className="grid grid-cols-1 gap-6" onSubmit={(e) => {
            e.preventDefault();
            if (busy) return;
            if (unlisted) { void retry(); return; }
            if (step === STEPS.length - 1) {
              if (account) void submit(); else onConnect();
              return;
            }
            try {
              if (step === 0) { tokenTags(f); assertSequenced(lookup.info); } else ruleTags(f);
              setError(''); setStep(step + 1);
            } catch (reason) { setError(message(reason)); }
          }}>
            {step === 0 && (
              <fieldset className="grid gap-4 sm:grid-cols-2" disabled={busy}>
                <Field label="Token process ID" className="sm:col-span-2">
                  <Input className="font-mono" value={f.token} onChange={set('token')} placeholder="43-character id" autoFocus />
                  <TokenStatus lookup={lookup} />
                </Field>
                <Field label="Name"><Input value={f.name} onChange={set('name')} maxLength={64} /></Field>
                <div className="grid grid-cols-2 gap-4">
                  <Field label="Ticker"><Input value={f.ticker} onChange={set('ticker')} maxLength={32} /></Field>
                  <Field label="Decimals"><Input className="num" value={f.denomination} onChange={set('denomination')} inputMode="numeric" /></Field>
                </div>
              </fieldset>
            )}
            {step === 1 && (
              <fieldset className="grid grid-cols-2 gap-4 sm:grid-cols-3" disabled={busy}>
                <Field label={`Stake to propose (${f.ticker})`}><Input className="num" value={f.threshold} onChange={set('threshold')} inputMode="decimal" autoFocus /></Field>
                <Field label={`Proposal deposit (${f.ticker})`}><Input className="num" value={f.deposit} onChange={set('deposit')} inputMode="decimal" /></Field>
                <Field label="Voting period (days)"><Input className="num" value={f.votingDays} onChange={set('votingDays')} inputMode="decimal" /></Field>
                <Field label="Quorum (%)"><Input className="num" value={f.quorum} onChange={set('quorum')} inputMode="decimal" /></Field>
                <Field label="Pass (% yes)"><Input className="num" value={f.pass} onChange={set('pass')} inputMode="decimal" /></Field>
                <Field label="Unstake delay (days)"><Input className="num" value={f.unstakeDays} onChange={set('unstakeDays')} inputMode="decimal" /></Field>
                <Field label="Max open proposals"><Input className="num" value={f.maxActive} onChange={set('maxActive')} inputMode="numeric" /></Field>
              </fieldset>
            )}
            {step === 2 && (
              <Table>
                <TableBody>
                  {review.map(([k, v]) => <TableRow key={k}><TableHead>{k}</TableHead><TableCell className="num break-words">{v}</TableCell></TableRow>)}
                </TableBody>
              </Table>
            )}
            {error && <p className="rounded-2xl bg-destructive/10 p-3.5 text-sm text-destructive" role="alert">{error}</p>}
            <div className="flex min-w-0 gap-3">
              {step > 0 && (
                <Button type="button" size="lg" variant="outline" className="px-4 sm:px-7" aria-label="Back" disabled={busy} onClick={() => setStep(step - 1)}>
                  <ArrowLeft /><span className="hidden sm:inline">Back</span>
                </Button>
              )}
              {unlisted ? (
                <>
                  <Button type="button" size="lg" variant="outline" disabled={busy}
                          onClick={() => onCreated(unlisted.node, unlisted.dao)}>Open</Button>
                  <Button type="button" size="lg" variant="coral" className="min-w-0 flex-1" disabled={busy || !account}
                          onClick={() => void retry()}><span className="truncate">{busy ? 'Listing…' : 'List DAO'}</span></Button>
                </>
              ) : step < STEPS.length - 1 ? (
                <Button type="submit" size="lg" className="min-w-0 flex-1" disabled={busy}>Next <ArrowRight /></Button>
              ) : (
                <Button type="submit" size="lg" variant="coral" className="min-w-0 flex-1 px-5 sm:px-7" disabled={busy}>
                  <Sparkles /> <span className="truncate">{busy ? 'Creating…' : account ? 'Create DAO' : 'Connect wallet'}</span>
                </Button>
              )}
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}

function TokenStatus({ lookup }: { lookup: Lookup }) {
  if (lookup.state === 'idle') return null;
  return (
    <span className={cn('flex items-center gap-1.5 text-xs', lookup.state === 'found' ? 'font-semibold text-yes' : 'text-muted-foreground')}>
      {lookup.state === 'loading' && <><Loader2 className="h-3.5 w-3.5 animate-spin" /> Looking up</>}
      {lookup.state === 'found' && <><Check className="h-3.5 w-3.5" /> {lookup.name}</>}
      {lookup.state === 'missing' && 'No token info published'}
    </span>
  );
}

function Field({ label, className, children }: { label: string; className?: string; children: React.ReactNode }) {
  return (
    <Label className={`grid gap-2 ${className ?? ''}`}>
      <span className="text-xs font-semibold text-muted-foreground">{label}</span>
      {children}
    </Label>
  );
}
