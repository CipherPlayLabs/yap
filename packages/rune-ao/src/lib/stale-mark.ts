/**
 * A small "Updated 14s ago" pill, shown only while a page is showing held
 * values (the transport's `onReadsStale`): polls are failing and what is on
 * screen is the last good read. Plain DOM, so every site gets the same mark
 * whatever it renders with. It removes itself the moment a good read lands.
 */
type StaleSource = {
  readsStaleSince(): number | null;
  onReadsStale(fn: (since: number | null) => void): () => void;
};

const STYLE = [
  'position:fixed', 'left:12px', 'bottom:12px', 'z-index:2147483000', 'display:flex', 'align-items:center',
  'gap:6px', 'padding:4px 10px', 'border-radius:999px', 'border:1px solid rgba(255,190,74,.45)',
  'background:rgba(12,12,18,.88)', 'color:#c9c9d6', 'font:500 12px/1.3 system-ui,sans-serif',
  'pointer-events:none', 'font-variant-numeric:tabular-nums',
].join(';');
const DOT = 'width:6px;height:6px;border-radius:50%;background:#ffbe4a;flex:none';

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h`;
}

export function mountStaleMark(source: StaleSource): () => void {
  if (typeof document === 'undefined') return () => undefined;
  let el: HTMLElement | null = null;
  let text: HTMLElement | null = null;
  let tick: ReturnType<typeof setInterval> | null = null;
  const render = (since: number | null) => {
    if (since === null) {
      if (tick !== null) clearInterval(tick);
      tick = null; el?.remove(); el = null;
      return;
    }
    if (!el) {
      el = document.createElement('div');
      el.setAttribute('role', 'status');
      el.setAttribute('style', STYLE);
      el.innerHTML = `<span style="${DOT}"></span>`;
      text = document.createElement('span');
      el.appendChild(text);
      document.body.appendChild(el);
    }
    const draw = () => { if (text) text.textContent = `Updated ${ago(Date.now() - since)} ago`; };
    draw();
    if (tick !== null) clearInterval(tick);
    tick = setInterval(draw, 1000);
  };
  render(source.readsStaleSince());
  const off = source.onReadsStale(render);
  return () => { off(); render(null); };
}
