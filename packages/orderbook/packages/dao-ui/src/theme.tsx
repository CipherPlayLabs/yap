/**
 * The themed scope every DAO view renders inside. A host reskins by CSS
 * variables (`--yap-*`, see theme.css) and hook classes (`yap-card`, `yap-btn`,
 * `yap-badge`, `yap-input`, `yap-tabs`, `yap-dialog`) set under its own class:
 *
 *   <DaoScope theme={{ className: 'my-dao' }}>…</DaoScope>
 *   .my-dao { --yap-primary: #7a5cff; }  .my-dao .yap-card { border-radius: 0; }
 *
 * Dialogs and tooltips portal into a body-level copy of the scope, so they
 * carry the same class and variables.
 */
import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { PortalContext } from './portal';
import { TooltipProvider } from './ui/tooltip';
import { cn } from './lib/utils';

export interface DaoTheme {
  /** Added next to `yap-dao` on the scope and on its portal container. */
  className?: string;
  /** Inline variables, e.g. `{ '--yap-primary': 'rgb(150 122 255)' }`. */
  style?: CSSProperties & Record<`--${string}`, string>;
}

export function DaoScope({ theme, children }: { theme?: DaoTheme; children: ReactNode }) {
  const scope = cn('yap-dao', theme?.className);
  const style = JSON.stringify(theme?.style ?? {});
  const [portal, setPortal] = useState<HTMLElement>();
  useEffect(() => {
    const el = document.createElement('div');
    el.className = scope;
    for (const [key, value] of Object.entries(JSON.parse(style) as Record<string, string>)) {
      if (key.startsWith('--')) el.style.setProperty(key, value);
      else (el.style as unknown as Record<string, string>)[key] = value;
    }
    document.body.appendChild(el);
    setPortal(el);
    return () => el.remove();
  }, [scope, style]);
  return (
    <div className={scope} style={theme?.style}>
      <TooltipProvider delayDuration={200}>
        <PortalContext.Provider value={portal}>{children}</PortalContext.Provider>
      </TooltipProvider>
    </div>
  );
}
