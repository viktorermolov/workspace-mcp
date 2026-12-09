import { useLayoutEffect, useState } from 'preact/hooks';

/** Minimal history router: the server answers every interface path with index.html. */
const listeners = new Set<() => void>();

/**
 * What each history entry remembers about how the owner got there, so a back link can return to the
 * page they came from and say its title (redesign spec, section 3 conventions). `depth` counts the
 * entries pushed on the same page (a tab, a filter) since the owner arrived, so going back skips them.
 */
export interface CameFrom {
  from?: string;
  fromTitle?: string;
  depth?: number;
}

export function cameFrom(): CameFrom {
  const state: unknown = history.state;
  return state && typeof state === 'object' ? (state as CameFrom) : {};
}

/** The current page's title, as `Page` sets it in `document.title`. */
function currentTitle(): string {
  return document.title.replace(/ · Workspace$/, '');
}

/** Changes the address of the current entry without forgetting where the owner came from. */
export function replaceUrl(to: string): void {
  history.replaceState(history.state, '', to);
}

export function navigate(to: string, replace = false): void {
  if (to === location.pathname + location.search + location.hash) return;
  if (replace) replaceUrl(to);
  else {
    const here = location.pathname + location.search + location.hash;
    const samePage = new URL(to, location.href).pathname === location.pathname;
    const prev = cameFrom();
    const state: CameFrom = samePage
      ? { ...prev, depth: (prev.depth ?? 0) + 1 }
      : { from: here, fromTitle: currentTitle(), depth: 1 };
    history.pushState(state, '', to);
  }
  window.scrollTo(0, 0);
  for (const l of listeners) l();
}

export function useLocation(): { path: string; query: URLSearchParams } {
  const [, force] = useState(0);
  // A layout effect subscribes before any child's ordinary effect runs, so a redirect made by a child
  // on the first render (an old address) still re-renders the shell.
  useLayoutEffect(() => {
    const f = () => force((n) => n + 1);
    listeners.add(f);
    window.addEventListener('popstate', f);
    return () => {
      listeners.delete(f);
      window.removeEventListener('popstate', f);
    };
  }, []);
  return { path: location.pathname, query: new URLSearchParams(location.search) };
}

/** Matches "/tasks/:id" style patterns. */
export function match(pattern: string, path: string): Record<string, string> | null {
  const p = pattern.split('/').filter(Boolean);
  const s = path.split('/').filter(Boolean);
  if (p.length !== s.length) return null;
  const out: Record<string, string> = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i]!.startsWith(':')) out[p[i]!.slice(1)] = decodeURIComponent(s[i]!);
    else if (p[i] !== s[i]) return null;
  }
  return out;
}

/** Intercepts clicks on local links so they navigate without a page load. */
export function onLinkClick(e: MouseEvent): void {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = (e.target as HTMLElement).closest('a');
  if (!a || a.target || a.hasAttribute('download')) return;
  const href = a.getAttribute('href');
  if (!href || !href.startsWith('/') || href.startsWith('//') || href.startsWith('/api/')) return;
  e.preventDefault();
  navigate(href);
}
