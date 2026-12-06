/**
 * The connected wallet's own chat reactions, remembered in this browser. The
 * chat publishes only counts (products/yap/contracts/chat.lua), so this is the
 * only place "you reacted" can come from. Best effort: storage may be absent.
 */
import { useCallback, useEffect, useState } from 'react';

const KEPT = 500;

function load(key: string): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(key) ?? '[]') as string[]); } catch { return new Set(); }
}

/** `scope` names the process and wallet; an id is `<room>|<line>|<kind>`. */
export function useMyReactions(scope: string) {
  const key = `chat-reacted:${scope}`;
  const [mine, setMine] = useState(() => load(key));
  useEffect(() => setMine(load(key)), [key]);
  const toggle = useCallback((id: string, on?: boolean) => setMine((prev) => {
    const next = new Set(prev);
    if (on ?? !next.has(id)) next.add(id); else next.delete(id);
    try { localStorage.setItem(key, JSON.stringify([...next].slice(-KEPT))); } catch { /* storage unavailable */ }
    return next;
  }), [key]);
  return [mine, toggle] as const;
}
