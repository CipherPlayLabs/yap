import { useEffect, useState } from 'react';
import { Moon, Sun } from 'lucide-react';
import { Button } from '@runerealm/orderbook/dao-ui';
import { cn } from '@/lib/utils';

/** The speech bubble with three typing dots: the whole Yap mark. */
export function Bubble({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={cn('h-8 w-8', className)} aria-hidden="true">
      <path d="M6 4h20a4 4 0 0 1 4 4v12a4 4 0 0 1-4 4H14l-7 6v-6H6a4 4 0 0 1-4-4V8a4 4 0 0 1 4-4z" className="fill-primary" />
      <circle cx="10" cy="14" r="2" className="fill-primary-foreground motion-safe:animate-[pulse_1.4s_ease-in-out_infinite]" />
      <circle cx="16" cy="14" r="2" className="fill-primary-foreground motion-safe:animate-[pulse_1.4s_ease-in-out_0.2s_infinite]" />
      <circle cx="22" cy="14" r="2" className="fill-primary-foreground motion-safe:animate-[pulse_1.4s_ease-in-out_0.4s_infinite]" />
    </svg>
  );
}

export function Wordmark({ onClick }: { onClick?: () => void }) {
  return (
    <button type="button" onClick={onClick} aria-label="Yap home" className="flex shrink-0 items-center gap-2 rounded-full pr-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <Bubble className="h-9 w-9 -rotate-6" />
      <span className="font-display text-2xl font-extrabold tracking-tight">yap</span>
    </button>
  );
}

const THEME_KEY = 'yap-theme';

export function ThemeToggle() {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'));
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    try { localStorage.setItem(THEME_KEY, dark ? 'dark' : 'light'); } catch { /* storage may be blocked */ }
  }, [dark]);
  return (
    <Button variant="ghost" size="icon" onClick={() => setDark(!dark)} aria-label={dark ? 'Light mode' : 'Dark mode'}>
      {dark ? <Sun /> : <Moon />}
    </Button>
  );
}
