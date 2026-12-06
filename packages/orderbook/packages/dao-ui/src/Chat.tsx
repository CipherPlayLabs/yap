/**
 * A DAO's chat, kept by the DAO process itself (contracts/chat.lua, embedded in
 * dao.lua): the DAO's room is `<dao>` and a proposal's is `<dao>:p<id>`. The
 * DAO publishes every room in one `chat` key, as `dao` and `p<id>`, re-read
 * only when the DAO moves (`watchDao`). Only active stakers may post or react
 * (dao.lua `stakerOnly`).
 *
 * Holding is read, not checked: a badge is the author's wallet balance of the
 * DAO's token, read from the one bucket that holds it (`readHoldings`) -- no
 * slot, no hop, and never the token's whole state.
 * Staked tokens sit in the DAO, not the wallet, so they do not count.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Reply, Send, X } from 'lucide-react';
import { createAoClient } from '@runerealm/ao/client';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Card, CardContent, CardHeader, CardTitle } from './ui/card';
import { Input } from './ui/input';
import { Skeleton } from './ui/skeleton';
import { cn, HIT } from './lib/utils';
import { ID, message, short } from './lib/format';
import { readHoldings } from './lib/holders';
import { watchDao } from './lib/live';
import { readSession } from './lib/read-session';
import { useMyReactions } from './lib/my-reactions';
import type { Run } from './Dao';

interface Line { id: number; a: string; m: string; at: number; r?: number; x?: Record<string, number | string[]> }
const REACTIONS: Array<[string, string]> = [['up', '👍'], ['fire', '🔥'], ['laugh', '😂'], ['eyes', '👀'], ['down', '👎']];

interface Props {
  node: string; room: string; token: string; ticker: string; totalSupply?: string;
  account: string | null; busy: string; run: Run; title?: string;
  /** False when the wallet may not post (no active stake): the composer says so instead. */
  canPost?: boolean;
  /** Opens the host's wallet picker, offered in place of the composer with no wallet. */
  onConnect?: () => void;
}

export function DaoChat(props: Props) {
  return <ChatSession key={JSON.stringify([props.node, props.room, props.token, props.account])} {...props} />;
}

function ChatSession({ node, room, token, ticker, account, busy, run, title = 'Chat', canPost = true, onConnect }: Props) {
  const [dao, slug = 'dao'] = room.split(':');
  const [lines, setLines] = useState<Line[] | null>(null);
  const [balances, setBalances] = useState<Record<string, string>>({});
  const [text, setText] = useState('');
  const [replyTo, setReplyTo] = useState<Line | null>(null);
  /** The line being sent, shown at the end of the list until the read after it lands. */
  const [pending, setPending] = useState<{ m: string; r?: Line } | null>(null);
  const [holdersOnly, setHoldersOnly] = useState(false);
  const [error, setError] = useState('');
  const reading = useRef<{ refresh: () => Promise<void> } | null>(null);
  const list = useRef<HTMLOListElement>(null);
  const pinned = useRef(true);
  const [reacted, toggleReacted] = useMyReactions(`${dao}:${account ?? ''}`);
  const speak = !!account && canPost;

  const refresh = useCallback(() => reading.current?.refresh() ?? Promise.resolve(), []);
  useEffect(() => {
    const session = readSession(() => createAoClient({ node, process: dao }).readJSON<Record<string, Line[]>>('chat'), (rooms) => {
      setLines(rooms && !Array.isArray(rooms) && Array.isArray(rooms[slug]) ? rooms[slug] : []);
      setError('');
    }, (reason) => setError(message(reason)));
    reading.current = session;
    void session.refresh();
    const stop = watchDao(node, dao, () => session.refresh());
    return () => { session.dispose(); reading.current = null; stop(); };
  }, [node, dao, slug]);

  // Badges for the authors on screen; a balance already read is reused (readHoldings).
  const authors = useMemo(() => [...new Set((lines ?? []).map((l) => l.a))].sort().join(','), [lines]);
  useEffect(() => {
    if (!authors || !ID.test(token)) return;
    let live = true;
    readHoldings(node, token, authors.split(',')).then((held) => { if (live) setBalances(held); }).catch(() => undefined);
    return () => { live = false; };
  }, [node, token, authors]);

  // Newest at the bottom, beside the composer: follow it unless the reader scrolled up.
  useLayoutEffect(() => {
    const el = list.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [lines, pending, holdersOnly]);
  const onScroll = () => {
    const el = list.current;
    if (el) pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  };

  const holds = useCallback((a: string) => BigInt(balances[a] ?? '0') > 0n, [balances]);
  const visible = useMemo(() => (lines && holdersOnly ? lines.filter((l) => holds(l.a)) : lines ?? []), [lines, holdersOnly, holds]);
  const byId = useMemo(() => new Map((lines ?? []).map((l) => [l.id, l])), [lines]);
  const send = (tags: Record<string, string | number | undefined>) => createAoClient({ node, process: dao })
    .send<{ error?: string; On?: boolean }>(Object.entries(tags).filter(([, v]) => v !== undefined && v !== '')
      .map(([name, value]) => ({ name, value: String(value) })), { requiredOutbox: 'always' })
    .then((reply) => { if (reply?.error) throw new Error(reply.error); return reply; });
  const post = async () => {
    const m = text.trim();
    if (error || busy || !m) return;
    const r = replyTo ?? undefined;
    setPending({ m, r }); setText(''); setReplyTo(null);
    pinned.current = true;
    let ok = false;
    try {
      ok = await run('Sending', () => send({ Action: 'Post', Room: room, Text: m, ReplyTo: r?.id }), 'Sent');
    } finally {
      await refresh();
      setPending(null);
      if (!ok) { setText((now) => now || m); setReplyTo((now) => now ?? r ?? null); }
    }
  };
  const react = async (line: Line, kind: string) => {
    if (error || busy) return;
    try {
      await run('Reacting', async () => {
        const reply = await send({ Action: 'React', Room: room, Line: line.id, Reaction: kind });
        toggleReacted(`${room}|${line.id}|${kind}`, reply?.On);
      }, 'Done');
    } finally { await refresh(); }
  };

  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between space-y-0 pb-3">
        <CardTitle>{title}</CardTitle>
        <Button size="sm" variant={holdersOnly ? 'secondary' : 'ghost'} className={HIT} aria-pressed={holdersOnly}
                title={`Only wallets holding ${ticker}`} onClick={() => setHoldersOnly(!holdersOnly)}>
          Holders only
        </Button>
      </CardHeader>
      <CardContent className="space-y-3">
        {error && (
          <div className="flex items-center justify-between gap-3 text-sm" role="alert">
            <p className="font-medium">Chat unavailable</p>
            <Button size="sm" variant="outline" className={HIT} onClick={() => void refresh()}>Retry</Button>
          </div>
        )}
        <ol ref={list} onScroll={onScroll} aria-live="polite"
            className="max-h-96 space-y-2 overflow-y-auto overscroll-contain text-sm [overflow-wrap:anywhere]">
          {lines === null && !error && [0, 1, 2].map((i) => <li key={i} aria-hidden="true"><Skeleton className="h-16" /></li>)}
          {lines !== null && visible.length === 0 && !pending && <li className="text-muted-foreground">No messages</li>}
          {visible.map((l) => {
            const parent = l.r != null ? byId.get(l.r) : undefined;
            const held = BigInt(balances[l.a] ?? '0');
            return (
              <li key={l.id} className="space-y-1 rounded-xl bg-muted/50 px-3 py-2">
                {parent && (
                  <div className="truncate border-l-2 pl-2 text-xs text-muted-foreground">
                    <span className="font-mono">{short(parent.a)}</span> {parent.m}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono text-xs text-muted-foreground">{l.a === account ? 'You' : short(l.a)}</span>
                  {held > 0n && <Badge variant="yes" className="h-5 px-1.5 text-xs">holder</Badge>}
                </div>
                <div>{l.m}</div>
                <div className="flex flex-wrap items-center gap-1">
                  {REACTIONS.map(([kind, glyph]) => {
                    const v = l.x?.[kind];
                    // Counts; a line from before counts carries wallet lists.
                    const n = typeof v === 'number' ? v : v?.length ?? 0;
                    const mine = !!account && n > 0 && (Array.isArray(v) ? v.includes(account) : reacted.has(`${room}|${l.id}|${kind}`));
                    if (n === 0 && !speak) return null;
                    return (
                      <button key={kind} type="button" aria-label={`React with ${kind}`} aria-pressed={mine}
                              disabled={!speak || busy !== '' || !!error} onClick={() => void react(l, kind)}
                              className={cn(HIT, 'num rounded-full border px-1.5 text-xs transition-opacity',
                                n === 0 && 'opacity-60 hover:opacity-100 focus-visible:opacity-100',
                                mine && 'border-primary bg-primary/10')}>
                        {glyph}{n > 0 ? ` ${n}` : ''}
                      </button>
                    );
                  })}
                  {speak && (
                    <button type="button" aria-label="Reply" onClick={() => setReplyTo(l)}
                            className={cn(HIT, 'ml-1 rounded p-1 text-muted-foreground hover:text-foreground')}><Reply className="h-3.5 w-3.5" /></button>
                  )}
                </div>
              </li>
            );
          })}
          {pending && (
            <li className="space-y-1 rounded-xl bg-muted/50 px-3 py-2 opacity-60" aria-busy="true">
              {pending.r && (
                <div className="truncate border-l-2 pl-2 text-xs text-muted-foreground">
                  <span className="font-mono">{short(pending.r.a)}</span> {pending.r.m}
                </div>
              )}
              <div className="text-xs text-muted-foreground">You · sending</div>
              <div>{pending.m}</div>
            </li>
          )}
        </ol>
        {speak ? (
          <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); void post(); }}>
            {replyTo && (
              <div className="flex items-center justify-between gap-2 rounded-md bg-muted px-2 py-1 text-xs text-muted-foreground">
                <span className="truncate">Replying to <span className="font-mono">{short(replyTo.a)}</span>: {replyTo.m}</span>
                <button type="button" aria-label="Cancel reply" className={HIT} onClick={() => setReplyTo(null)}><X className="h-3.5 w-3.5" /></button>
              </div>
            )}
            <div className="flex gap-2">
              <Input value={text} maxLength={280} placeholder="Message" aria-label="Message"
                     onChange={(e) => setText(e.target.value.replace(/[\u0000-\u001f\u007f]/g, ' '))} />
              <Button type="submit" size="icon" aria-label="Send" disabled={busy !== '' || !!error || !text.trim()}><Send /></Button>
            </div>
          </form>
        ) : account ? (
          <p className="text-sm text-muted-foreground">Stake {ticker} to chat</p>
        ) : onConnect ? (
          <Button variant="outline" className="w-full" onClick={onConnect}>Connect wallet to chat</Button>
        ) : null}
      </CardContent>
    </Card>
  );
}
