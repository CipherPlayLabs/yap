/**
 * The early-access rewards program, on the sites that take part in it (the
 * game, the markets and the bridge; never the DAO, Yap or Rugless).
 *
 *   <WalletKit ...>
 *     <Rewards sign={(item) => getWallet()!.signDataItem(item)} api={rewardsApi(import.meta.env)}>
 *       ...
 *
 * An extension of the wallet kit: a wallet that is not in the program gets a
 * small prompt under the wallet button; joining is one signature over an
 * unposted ANS-104 item. The wallet menu gains a Rewards row that opens the
 * status drawer, and a Leaderboard link. After every confirmed
 * action (anything the site tracks from ACTION_EVENTS) the points are rescanned,
 * at most once per RESCAN_MS.
 *
 * Only raw points are shown. Nothing here receives, shows or implies a weight.
 */
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { onTrack, track } from '@paralith/analytics';
import { classify, Glyph, short, themeStyle, useOptionalWallet, useWalletExtension } from '@paralith/wallet-kit';
import {
  carryPreview, configOf, forgetToken, httpApi, readToken, RewardsError, mockApi, previewOn, released, REWARDS_API, REWARDS_PAGE, SigninNeeded,
  type Group, type LeaderRow, type LinkKind, type RewardsApi, type RewardsMe, type XTask,
} from './api';
import './rewards.css';

export * from './api';
/** Opens the rewards panel from page content (the landing's join buttons); null where rewards are off. */
const RewardsMenuContext = createContext<{ open(): void } | null>(null);
export const useRewardsMenu = () => useContext(RewardsMenuContext);

export interface SignInput { data: string; tags: { name: string; value: string }[] }

/**
 * The service, or its mock when the build sets VITE_REWARDS_MOCK=1.
 * VITE_REWARDS_RELEASED=1 opens it to everybody without asking the service.
 */
export function rewardsApi(env: Record<string, unknown>): RewardsApi {
  const base = typeof env.VITE_REWARDS_API === 'string' && env.VITE_REWARDS_API.trim();
  const api = env.VITE_REWARDS_MOCK === '1' ? mockApi() : httpApi(base || REWARDS_API);
  if (env.VITE_REWARDS_RELEASED !== '1') return api;
  return { ...api, config: async () => ({ links: {}, ...(await api.config().catch(() => null)), released: true }) };
}

/** Released, or this browser opted in: until then nothing of rewards renders, and nothing is fetched. */
export function useRewardsVisible(api: RewardsApi): boolean {
  const [visible, setVisible] = useState(previewOn);
  useEffect(() => {
    if (visible) return undefined;
    let live = true;
    void released(api).then((open) => { if (live && open) setVisible(true); });
    return () => { live = false; };
  }, [api, visible]);
  return visible;
}

/** The confirmed writes (docs/ANALYTICS.md) after which points may have moved. */
const ACTION_EVENTS = new Set([
  'game_joined', 'companion_adopted', 'companion_action', 'companion_leveled_up', 'arena_entered', 'arena_fight_started',
  'arena_fight_ended', 'hunt_started', 'daily_claimed', 'game_action',
  'order_placed', 'vault_deposited', 'venue_action', 'faucet_claimed',
  'bridge_deposited', 'bridge_redeemed', 'bridge_completed', 'bridge_released',
]);
/** Never ask the service to rescan more often than this. */
const RESCAN_MS = 10_000;

const LATER_MS = 7 * 24 * 3600 * 1000;
const laterKey = (address: string) => `paralith:rewards-later:${address}`;
const laterUntil = (address: string) => {
  try { return Number(localStorage.getItem(laterKey(address)) ?? 0) + LATER_MS; } catch { return 0; }
};

type JoinStep = 'idle' | 'check' | 'verify' | 'sign' | 'send';
const LINK_NAME: Record<LinkKind, string> = { x: 'X', discord: 'Discord', email: 'Email' };
/** What the service's `rewards_error` codes mean to the player. */
const LINK_ERROR: Record<string, string> = {
  signin: 'Sign in again to link.', unavailable: 'Linking is unavailable right now.', denied: 'Link cancelled.',
  expired: 'Link expired. Try again.', taken: 'Already linked to another wallet.', failed: 'Could not link.',
};

/** Strip our own return params, keep everything else. */
function cleanUrl(): string {
  const url = new URL(window.location.href);
  url.searchParams.delete('rewards_linked');
  url.searchParams.delete('rewards_error');
  return url.toString();
}

export function Rewards({ sign, api: given, enabled = true, children }: {
  sign(item: SignInput): Promise<ArrayBuffer | Uint8Array>;
  api?: RewardsApi;
  /** False where there is no wallet of the player's own (the Discord Activity). */
  enabled?: boolean;
  children?: ReactNode;
}) {
  const kit = useOptionalWallet();
  const api = useMemo(() => given ?? httpApi(), [given]);
  const visible = useRewardsVisible(api);
  const address = enabled && visible ? kit?.account('ao')?.address ?? null : null;
  const [me, setMe] = useState<RewardsMe | null>(null);
  const [loadError, setLoadError] = useState('');
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<JoinStep>('idle');
  const [joinError, setJoinError] = useState('');
  const [siteKey, setSiteKey] = useState('');
  const [flash, setFlash] = useState('');
  const [later, setLater] = useState(0);
  /** The session cookie lapsed: joining again signs in again. */
  const [signin, setSignin] = useState(false);
  const pending = useRef<{ nonce: string; message?: string } | null>(null);
  const linkedSeen = useRef(new Set<string>());
  const prompted = useRef(new Set<string>());
  const current = useRef(address);
  current.current = address;

  /** `fresh`: ask the service to rescan first (POST /refresh); otherwise read what it has. */
  const load = useCallback(async (fresh = false) => {
    const a = current.current;
    if (!a) return;
    try {
      const next = await (fresh ? api.refresh(a) : api.me(a));
      if (current.current !== a) return;
      setLoadError('');
      setMe((prev) => {
        // A link that completed while we watched (an email verified in another tab).
        if (prev?.joined) {
          for (const kind of ['x', 'discord', 'email'] as LinkKind[]) {
            if (prev.linked[kind] !== 'verified' && next.linked[kind] === 'verified' && !linkedSeen.current.has(`${a}:${kind}`)) {
              linkedSeen.current.add(`${a}:${kind}`);
              track('rewards_linked', { kind });
            }
          }
        }
        return next;
      });
    } catch (e) {
      if (current.current === a) setLoadError(e instanceof Error ? e.message : 'Rewards unavailable.');
    }
  }, [api]);
  const refresh = useCallback(() => load(false), [load]);

  // One rescan at a time, at most every RESCAN_MS; a request inside the window runs once at its end.
  const lastRescan = useRef(0);
  const rescanTimer = useRef<number | null>(null);
  const joined = Boolean(me?.joined);
  const rescan = useCallback(() => {
    if (!current.current || !joined || rescanTimer.current !== null) return;
    const wait = Math.max(0, lastRescan.current + RESCAN_MS - Date.now());
    rescanTimer.current = window.setTimeout(() => {
      rescanTimer.current = null;
      lastRescan.current = Date.now();
      void load(true);
    }, wait);
  }, [joined, load]);
  useEffect(() => () => { if (rescanTimer.current !== null) window.clearTimeout(rescanTimer.current); }, []);
  useEffect(() => onTrack((event) => { if (ACTION_EVENTS.has(event)) rescan(); }), [rescan]);

  useEffect(() => {
    setMe(null); setLoadError(''); setStep('idle'); setJoinError(''); setSiteKey(''); setSignin(false);
    setLater(address ? laterUntil(address) : 0);
    if (address) void refresh();
  }, [address, refresh]);

  // Back from X or Discord (or an email link): say so once, and drop the params.
  // A failure comes back with BOTH params (which link, and why), so the error wins.
  const returned = useRef<string | null>(null);
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const raw = params.get('rewards_linked');
    const kind = raw === 'x' || raw === 'discord' || raw === 'email' ? raw : null;
    const error = params.get('rewards_error');
    if (!kind && !error) return;
    if (error) {
      setFlash(LINK_ERROR[error] ?? LINK_ERROR.failed);
      if (error === 'signin') setSignin(true);
      if (error === 'unavailable' && kind) setOff((o) => ({ ...o, [kind]: true }));
    } else if (kind) {
      returned.current = kind;
      track('rewards_linked', { kind });
      setFlash(`${LINK_NAME[kind]} linked`);
    }
    window.history.replaceState(window.history.state, '', cleanUrl());
    setOpen(true);
  }, []);
  useEffect(() => {
    if (!address) return;
    if (returned.current) linkedSeen.current.add(`${address}:${returned.current}`);
    readToken(address); // a token kept only in this site's storage moves to the shared cookie
  }, [address]);

  // Links the service says are not running yet (or that answered "unavailable") show as coming soon.
  const [off, setOff] = useState<Partial<Record<LinkKind, boolean>>>({});
  useEffect(() => {
    if (!visible) return undefined;
    let live = true;
    void configOf(api).then((c) => {
      if (live) setOff((o) => ({ ...o, ...Object.fromEntries(Object.entries(c.links).map(([k, v]) => [k, v === false])) }));
    });
    return () => { live = false; };
  }, [api, visible]);

  // Disconnecting the AO wallet signs it out of rewards on every site.
  const lastAo = useRef<string | null>(null);
  lastAo.current = kit?.account('ao')?.address ?? lastAo.current;
  useEffect(() => onTrack((event, props) => {
    if (event === 'wallet_disconnected' && props?.chain === 'ao' && lastAo.current) {
      forgetToken(lastAo.current);
      lastAo.current = null;
    }
  }), []);

  // Re-read when the player comes back to the tab with the drawer open or an email waiting.
  useEffect(() => {
    if (!address || !(open || me?.linked.email === 'pending')) return undefined;
    const onFocus = () => { if (document.visibilityState === 'visible') rescan(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => { window.removeEventListener('focus', onFocus); document.removeEventListener('visibilitychange', onFocus); };
  }, [address, open, me?.linked.email, rescan]);

  const finishJoin = useCallback(async (turnstileToken: string) => {
    const a = current.current;
    const n = pending.current;
    if (!a || !n) return;
    try {
      setStep('sign');
      const signed = await sign({
        data: n.message ?? `Join the Paralith early-access rewards program.\nNonce: ${n.nonce}`,
        tags: [
          { name: 'Action', value: 'Rewards-Join' },
          { name: 'Nonce', value: n.nonce },
          { name: 'App', value: 'Paralith' },
        ],
      });
      setStep('send');
      await api.join(a, signed instanceof Uint8Array ? signed : new Uint8Array(signed), turnstileToken);
      track('rewards_joined');
      setSignin(false);
      pending.current = null;
      setSiteKey('');
      setStep('idle');
      setOpen(true);
      await refresh();
    } catch (e) {
      pending.current = null;
      setSiteKey('');
      setStep('idle');
      setJoinError(classify(e) === 'rejected' ? 'Signature declined.' : e instanceof Error ? e.message : 'Could not join.');
    }
  }, [api, refresh, sign]);

  const join = useCallback(async () => {
    const a = current.current;
    if (!a || step !== 'idle') return;
    setJoinError('');
    setStep('check');
    try {
      const n = await api.nonce(a);
      pending.current = { nonce: n.nonce, message: n.message };
      if (n.turnstileSiteKey) { setSiteKey(n.turnstileSiteKey); setStep('verify'); return; }
      await finishJoin('');
    } catch (e) {
      setStep('idle');
      setJoinError(e instanceof Error ? e.message : 'Could not join.');
    }
  }, [api, finishJoin, step]);

  const dismiss = useCallback(() => {
    if (!address) return;
    try { localStorage.setItem(laterKey(address), String(Date.now())); } catch { /* private window */ }
    setLater(Date.now() + LATER_MS);
  }, [address]);

  const openPanel = useCallback(() => {
    setOpen(true);
    track('rewards_panel_opened');
    rescan();
  }, [rescan]);

  const menu = useMemo(() => ({ open: openPanel }), [openPanel]);

  const showPrompt = Boolean(address && me && !me.joined && !open && Date.now() >= later);
  useEffect(() => {
    if (showPrompt && address && !prompted.current.has(address)) {
      prompted.current.add(address);
      track('rewards_join_prompted');
    }
  }, [showPrompt, address]);

  const joinUi = <JoinBlock label={signin ? 'Sign in' : 'Join'} step={step} error={joinError} siteKey={siteKey} onJoin={join} onToken={finishJoin} />;
  const prompt = showPrompt ? (
    <div className="pwk-rewards-prompt" role="dialog" aria-label="Rewards">
      <div className="pwk-rewards-prompt-head">
        <strong>Early-access rewards</strong>
        <button type="button" className="pwk-close" aria-label="Not now" onClick={dismiss}>
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5.5 5.5 9 9m0-9-9 9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
        </button>
      </div>
      {joinUi}
      {step === 'idle' && <button type="button" className="pwk-link pwk-rewards-later" onClick={dismiss}>Not now</button>}
    </div>
  ) : null;

  // One shape whether on or off, so switching (the trade site's DAO tab) never remounts the page.
  const on = enabled && visible && kit;
  useWalletExtension('rewards', on && kit.account('ao') ? {
    items: [
      { id: 'rewards', label: 'Rewards', icon: Glyph.star, order: 200, run: openPanel },
      { id: 'leaderboard', label: 'Leaderboard', icon: Glyph.board, order: 210, href: carryPreview(REWARDS_PAGE) },
    ],
    under: prompt,
  } : null);
  return (
    <RewardsMenuContext.Provider value={on ? menu : null}>
      {children}
      {on && (
        <Drawer open={open} onClose={() => { setOpen(false); setFlash(''); }} api={api} address={address} me={me}
               loadError={loadError} retry={() => void refresh()} joinUi={joinUi} flash={flash} signin={signin} onSignin={() => setSignin(true)}
               off={off} onOff={(kind) => setOff((o) => ({ ...o, [kind]: true }))}
               connect={() => { setOpen(false); kit.open('ao'); }} theme={kit.app.theme} />
      )}
    </RewardsMenuContext.Provider>
  );
}

// -- joining ---------------------------------------------------------------------------

const STEP_TEXT: Record<Exclude<JoinStep, 'idle'>, string> = {
  check: 'Preparing…', verify: 'Complete the check', sign: 'Sign in your wallet…', send: 'Joining…',
};

function JoinBlock({ label, step, error, siteKey, onJoin, onToken }: {
  label: string; step: JoinStep; error: string; siteKey: string; onJoin(): void; onToken(token: string): void;
}) {
  return (
    <div className="pwk-rewards-join">
      <p className="pwk-rewards-note">Free signature. Not a transaction.</p>
      {step === 'verify' && siteKey && <Turnstile siteKey={siteKey} onToken={onToken} />}
      <button type="button" className="pwk-btn pwk-btn-primary" disabled={step !== 'idle'} onClick={onJoin}>
        {step !== 'idle' && step !== 'verify' && <span className="pwk-spin" aria-hidden="true" />}
        {step === 'idle' ? label : STEP_TEXT[step]}
      </button>
      {error && <p className="pwk-rewards-error" role="alert">{error}</p>}
    </div>
  );
}

interface TurnstileApi {
  render(el: HTMLElement, opts: { sitekey: string; theme?: string; callback(token: string): void }): string;
  remove(id: string): void;
}
let turnstileScript: Promise<TurnstileApi> | null = null;
function loadTurnstile(): Promise<TurnstileApi> {
  const w = window as unknown as { turnstile?: TurnstileApi };
  if (w.turnstile) return Promise.resolve(w.turnstile);
  turnstileScript ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    s.async = true;
    s.onload = () => (w.turnstile ? resolve(w.turnstile) : reject(new Error('Verification unavailable.')));
    s.onerror = () => { turnstileScript = null; reject(new Error('Verification unavailable.')); };
    document.head.appendChild(s);
  });
  return turnstileScript;
}

function Turnstile({ siteKey, onToken }: { siteKey: string; onToken(token: string): void }) {
  const ref = useRef<HTMLDivElement>(null);
  const cb = useRef(onToken);
  cb.current = onToken;
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let id: string | null = null;
    let live = true;
    loadTurnstile().then((t) => {
      if (live && ref.current) id = t.render(ref.current, { sitekey: siteKey, theme: 'auto', callback: (token) => cb.current(token) });
    }, () => { if (live) setFailed(true); });
    return () => {
      live = false;
      const t = (window as unknown as { turnstile?: TurnstileApi }).turnstile;
      if (id && t) t.remove(id);
    };
  }, [siteKey]);
  return failed ? <p className="pwk-rewards-error" role="alert">Verification unavailable.</p> : <div ref={ref} className="pwk-rewards-turnstile" />;
}

// -- the drawer ---------------------------------------------------------------------------

/* Straight strokes, butt caps, mitred joins: the game's icon rules (DESIGN.md §4). */
const stroke = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'butt', strokeLinejoin: 'miter' } as const;
const Check = () => <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m4.5 10.5 3.5 3.5 7.5-8" {...stroke} /></svg>;
const Arrow = () => <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m7.5 5 5 5-5 5" {...stroke} /></svg>;
const Plus = () => <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 5v10M5 10h10" {...stroke} /></svg>;
const Close = () => <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5.5 5.5 9 9m0-9-9 9" {...stroke} /></svg>;
const Flame = () => <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 2.5 14.5 8v5.5L11.5 17.5h-3l-3-4V9L8 11.5z" {...stroke} /></svg>;

function Drawer({ open, onClose, api, address, me, loadError, retry, joinUi, flash, signin, onSignin, off, onOff, connect, theme }: {
  open: boolean; onClose(): void; api: RewardsApi; address: string | null; me: RewardsMe | null;
  loadError: string; retry(): void; joinUi: ReactNode; flash: string; signin: boolean; onSignin(): void;
  off: Partial<Record<LinkKind, boolean>>; onOff(kind: LinkKind): void; connect(): void;
  theme?: Parameters<typeof themeStyle>[0];
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);

  let body: ReactNode;
  if (!address) {
    body = <button type="button" className="pwk-btn pwk-btn-primary" onClick={connect}>Connect AO wallet</button>;
  } else if (!me) {
    body = loadError
      ? <div className="pwk-failure" role="alert"><span>{loadError}</span><button type="button" className="pwk-link" onClick={retry}>Retry</button></div>
      : <div className="pwk-empty"><span className="pwk-spin" aria-hidden="true" /></div>;
  } else if (!me.joined) {
    body = joinUi;
  } else {
    body = <>{signin && joinUi}<Status api={api} address={address} me={me} retry={retry} onSignin={onSignin} off={off} onOff={onOff} /></>;
  }

  return createPortal(
    <dialog ref={ref} className="pwk pwk-rewards-drawer" style={themeStyle(theme)} aria-labelledby={titleId}
            onCancel={(e) => { e.preventDefault(); onClose(); }}
            onClick={(e) => { if (e.target === ref.current) onClose(); }}>
      {open && (
        <div className="pwk-rw-body">
          <header className="pwk-rw-head">
            <h2 id={titleId}>Rewards</h2>
            {me?.legacy && <span className="pwk-rewards-badge" title="LegacyNet player: 10x on your airdrop">Legacy · 10x</span>}
            {address && <code className="pwk-mono" title={address}>{short(address)}</code>}
            <button type="button" className="pwk-close" aria-label="Close" onClick={onClose}><Close /></button>
          </header>
          {flash && <div className="pwk-rewards-flash" role="status">{flash}</div>}
          {body}
          <a className="pwk-link pwk-rewards-board" href={carryPreview(REWARDS_PAGE)}>Leaderboard</a>
        </div>
      )}
    </dialog>,
    document.body,
  );
}

type LinkProps = { api: RewardsApi; address: string; me: RewardsMe; retry(): void; onSignin(): void;
  off: Partial<Record<LinkKind, boolean>>; onOff(kind: LinkKind): void };

function Status({ api, address, me, retry, onSignin, off, onOff }: LinkProps) {
  return (
    <>
      <div className="pwk-rw-top">
        <div className="pwk-rw-stat">
          <span>Points</span>
          <strong className="pwk-mono">{me.points.toLocaleString()}</strong>
        </div>
        <div className="pwk-rw-stat" data-lit={me.streakToday || undefined}
             title={me.streakToday ? 'Counted today' : 'Not yet today'}>
          <span>Streak</span>
          <strong className="pwk-mono"><Flame />{me.streakDays}d{me.streakToday && <Check />}</strong>
        </div>
      </div>
      <Links api={api} address={address} me={me} retry={retry} onSignin={onSignin} off={off} onOff={onOff} />
      <div className="pwk-rw-groups">
        {me.groups.map((g) => <GroupRow key={g.key} group={g} />)}
        <XTasks api={api} address={address} retry={retry} onSignin={onSignin} />
      </div>
    </>
  );
}

function GroupRow({ group }: { group: Group }) {
  const total = group.done.length + group.todo.length;
  return (
    <details className="pwk-rw-group">
      <summary>
        <span>{group.label}</span>
        <small className="pwk-mono" data-full={total > 0 && group.done.length === total || undefined}>{group.done.length}/{total}</small>
        <Arrow />
      </summary>
      <ul>
        {group.done.map((a) => <li key={a.id} data-done=""><Check /><span>{a.label}</span></li>)}
        {group.todo.map((a) => (
          <li key={a.id}>
            {a.href ? <a href={carryPreview(a.href)}><span>{a.label}</span><Arrow /></a> : <span>{a.label}</span>}
          </li>
        ))}
      </ul>
    </details>
  );
}

/** X, Discord and email as three chips: linked ones say so, the rest start linking on a click. */
function Links({ api, address, me, retry, onSignin, off, onOff }: LinkProps) {
  const [busy, setBusy] = useState<LinkKind | ''>('');
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [email, setEmail] = useState('');
  const fail = (e: unknown, fallback: string) => {
    if (e instanceof SigninNeeded) onSignin();
    setError(e instanceof Error ? e.message : fallback);
  };
  const go = async (kind: 'x' | 'discord') => {
    setBusy(kind); setError('');
    track('rewards_link_started', { kind });
    try {
      window.location.assign(await api.linkStart(kind, address, cleanUrl()));
    } catch (e) {
      setBusy('');
      fail(e, 'Could not link.');
    }
  };
  const send = async () => {
    setBusy('email'); setError('');
    track('rewards_link_started', { kind: 'email' });
    try {
      await api.linkEmail(address, email.trim());
      setEditing(false); setEmail('');
      retry();
    } catch (e) {
      if (e instanceof RewardsError && e.status === 503) { setEditing(false); onOff('email'); } else fail(e, 'Could not send.');
    } finally {
      setBusy('');
    }
  };
  const chip = (kind: LinkKind) => {
    const state = me.linked[kind];
    if (state === 'verified') return <span key={kind} className="pwk-rw-chip" data-state="verified"><Check />{LINK_NAME[kind]}</span>;
    if (off[kind]) return <span key={kind} className="pwk-rw-chip" data-state="off" aria-disabled="true">{LINK_NAME[kind]}<small>Coming soon</small></span>;
    const click = kind === 'email' ? () => { setError(''); setEditing((v) => !v); } : () => void go(kind);
    return (
      <button key={kind} type="button" className="pwk-rw-chip" data-state={state} disabled={Boolean(busy)}
              aria-expanded={kind === 'email' ? editing : undefined} onClick={click}>
        {busy === kind ? <span className="pwk-spin" aria-hidden="true" /> : <Plus />}
        {LINK_NAME[kind]}{state === 'pending' && <small>pending</small>}
      </button>
    );
  };
  return (
    <div className="pwk-rw-links">
      <div className="pwk-rw-links-head" title="Each linked account boosts your airdrop">
        <span>Airdrop boosts</span>
        <small className="pwk-mono">{(['x', 'discord', 'email'] as LinkKind[]).filter((k) => me.linked[k] === 'verified').length}/3</small>
      </div>
      <div className="pwk-rw-chips">{(['x', 'discord', 'email'] as LinkKind[]).map(chip)}</div>
      {editing && !off.email && (
        <form className="pwk-rewards-email" data-private="" onSubmit={(e) => { e.preventDefault(); void send(); }}>
          <input type="email" required autoComplete="email" placeholder="you@example.com" aria-label="Email"
                 value={email} onChange={(e) => setEmail(e.target.value)} disabled={busy === 'email'} />
          <button type="submit" className="pwk-btn pwk-btn-primary" disabled={busy === 'email' || !email.trim()}>
            {busy === 'email' ? <span className="pwk-spin" aria-hidden="true" /> : 'Send'}
          </button>
        </form>
      )}
      {error && <p className="pwk-rewards-error" role="alert">{error}</p>}
    </div>
  );
}

/** What to do on X, each linking to where it is done, and one check for all of them. */
function XTasks({ api, address, retry, onSignin }: { api: RewardsApi; address: string; retry(): void; onSignin(): void }) {
  const [tasks, setTasks] = useState<XTask[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    setTasks(null);
    api.xTasks(address).then((t) => { if (live) setTasks(t); }, () => { if (live) setTasks([]); });
    return () => { live = false; };
  }, [api, address]);
  if (!tasks?.length) return null;

  const check = async () => {
    setBusy(true); setError('');
    try {
      const next = await api.checkX(address);
      if (next.length) setTasks(next);
      retry();
    } catch (e) {
      if (e instanceof SigninNeeded) onSignin();
      setError(e instanceof Error ? e.message : 'Could not check.');
    } finally {
      setBusy(false);
    }
  };
  const done = tasks.filter((t) => t.done).length;
  return (
    <details className="pwk-rw-group">
      <summary>
        <span>X</span>
        <small className="pwk-mono" data-full={done === tasks.length || undefined}>{done}/{tasks.length}</small>
        <Arrow />
      </summary>
      <ul>
        {tasks.map((t) => (
          <li key={t.id} data-done={t.done ? '' : undefined} className="pwk-rw-task">
            {t.done ? <Check /> : null}
            {t.href && !t.done
              ? <a href={t.href} target="_blank" rel="noreferrer noopener"><span>{t.label}</span><Arrow /></a>
              : <span>{t.label}</span>}
            {t.points > 0 && <small className="pwk-mono">{t.points}</small>}
          </li>
        ))}
      </ul>
      <div className="pwk-rw-check">
        <button type="button" className="pwk-btn" disabled={busy} onClick={() => void check()}>
          {busy ? <span className="pwk-spin" aria-hidden="true" /> : 'Check my X activity'}
        </button>
        {error && <p className="pwk-rewards-error" role="alert">{error}</p>}
      </div>
    </details>
  );
}

// -- the leaderboard ---------------------------------------------------------------------------

/** The public board: shortened address, points, coverage, how many links, Legacy. Never a handle, an email or which link. */
export function RewardsLeaderboard({ api, limit = 100, you }: { api: RewardsApi; limit?: number; you?: string | null }) {
  const [rows, setRows] = useState<LeaderRow[] | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => {
    setError('');
    api.leaderboard(limit).then(setRows, (e) => setError(e instanceof Error ? e.message : 'Leaderboard unavailable.'));
  }, [api, limit]);
  useEffect(load, [load]);

  if (error) return <div className="pwk-failure" role="alert"><span>{error}</span><button type="button" className="pwk-link" onClick={load}>Retry</button></div>;
  if (!rows) return <div className="pwk-empty"><span className="pwk-spin" aria-hidden="true" /></div>;
  if (!rows.length) return <p className="pwk-rewards-note">No entries yet.</p>;
  const mine = (address: string) => Boolean(you) && (address === you || address === short(you!));
  return (
    <div className="pwk-rewards-table-wrap">
      <table className="pwk-rewards-table">
        <thead>
          <tr><th>#</th><th>Address</th><th>Points</th><th>Coverage</th><th>Linked</th><th /></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={`${r.rank}:${r.address}`} data-you={mine(r.address) || undefined}>
              <td className="pwk-mono">{r.rank}</td>
              <td className="pwk-mono" title={r.address}>{short(r.address)}{mine(r.address) && <small> You</small>}</td>
              <td className="pwk-mono">{r.points.toLocaleString()}</td>
              <td className="pwk-mono">{r.coverage}%</td>
              <td>{r.linkedCount > 0
                ? <span className="pwk-rewards-tick" aria-label={`${r.linkedCount} of 3 linked`}><Check /><span className="pwk-mono">{r.linkedCount}</span></span>
                : <span aria-label="None linked">·</span>}</td>
              <td>{r.legacy && <span className="pwk-rewards-badge">Legacy</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
