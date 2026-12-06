export const ID = /^[A-Za-z0-9_-]{43}$/;
export const short = (address: string) => `${address.slice(0, 5)}…${address.slice(-4)}`;
export const when = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
export const message = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason));
/** Time left until `ms` as "2d 4h", "3h 12m" or "45m"; "ended" once past. */
export function remaining(ms: number, now = Date.now()) {
  const minutes = Math.floor((ms - now) / 60_000);
  if (ms <= now) return 'ended';
  if (minutes === 0) return '<1m';
  const d = Math.floor(minutes / 1440); const h = Math.floor((minutes % 1440) / 60); const m = minutes % 60;
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
}
