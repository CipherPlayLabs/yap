/**
 * "Open in Lunar": the one place every site builds its explorer link.
 *
 * Our own Lunar (products/lunar) reads messages, schedules and results from our
 * nodes; public Lunar cannot compute our processes. A site may point at another
 * build with `VITE_LUNAR_URL`.
 */
import { trackSignedWrites, type SignedWrite } from './transport/hyperbeam.js';

export const DEFAULT_LUNAR_URL = 'https://lunar.paralithmarkets.com';

const configured = String(((import.meta as any).env ?? {}).VITE_LUNAR_URL ?? '').trim().replace(/\/+$/, '');
export const LUNAR_URL = configured || DEFAULT_LUNAR_URL;

export type LunarTarget = { message?: string | null; slot?: number | null };
export type LunarLink = { href: string; label: string };

const ID = /^[A-Za-z0-9_-]{43}$/;

/**
 * The signed message and, with its slot, what it computed. Never a process
 * page: a link that cannot name the message is no link, not the process's list.
 */
export function lunarHref(at: LunarTarget, base: string = LUNAR_URL): string | undefined {
  if (!at.message || !ID.test(at.message)) return undefined;
  const slot = typeof at.slot === 'number' && Number.isSafeInteger(at.slot) && at.slot >= 0 ? `?slot=${at.slot}` : '';
  return `${base}/#/explorer/${at.message}${slot}`;
}

export function lunarLink(at: LunarTarget, base?: string): LunarLink | undefined {
  const href = lunarHref(at, base);
  return href ? { href, label: 'Open in Lunar' } : undefined;
}

/** The link for an action's signed messages: the last one, whose result the action reports. */
export function signedLink(writes: SignedWrite[], base?: string): LunarLink | undefined {
  const last = writes[writes.length - 1];
  return last ? lunarLink({ message: last.id, slot: last.slot }, base) : undefined;
}

/** Run a user action and return its value with the Lunar link to what it signed (none if it signed nothing). */
export async function withLunarLink<T>(body: () => Promise<T>): Promise<{ value: T; link?: LunarLink }> {
  const { value, writes } = await trackSignedWrites(body);
  return { value, link: signedLink(writes) };
}

/** The link as a toast action button (sonner's `action`): opens Lunar in a new tab. */
export function lunarAction(link?: LunarLink): { label: string; onClick: () => void } | undefined {
  return link ? { label: link.label, onClick: () => { globalThis.open?.(link.href, '_blank', 'noopener,noreferrer'); } } : undefined;
}

export type { SignedWrite };
