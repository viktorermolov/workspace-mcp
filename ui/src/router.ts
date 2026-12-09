import { useLayoutEffect, useState } from 'preact/hooks';
import { afterDelay } from './timers.ts';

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
  /** Position in this tab's history, so a cancelled Back or Forward can return (see `setLeaveGuard`). */
  idx?: number;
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
  herePage = pageOf();
}

/**
 * A form with unsaved input asks before the owner leaves it (redesign spec, principle 4). The guard returns
 * true when leaving is fine: nothing is unsaved, or the owner confirmed. Only one form guards at a time.
 */
let leaveGuard: (() => boolean) | null = null;

export function setLeaveGuard(guard: () => boolean): () => void {
  leaveGuard = guard;
  return () => {
    if (leaveGuard === guard) leaveGuard = null;
  };
}

/** True when the page may be left: no form guards it, or the owner agreed to discard the input. */
export function confirmLeave(): boolean {
  return !leaveGuard || leaveGuard();
}

// The browser's own Back or Forward (or a swipe back) has already moved when `popstate` fires. When the owner
// keeps the unsaved input, this listener (added before any page's) stops the page from changing and moves
// history back to the entry the owner was on. Every entry of this tab carries its position (`idx`) for that:
// the first entry is stamped when the interface loads, entries the interface pushes carry it, and an entry the
// browser makes itself (a fragment link such as "Skip to content") is stamped when it appears.

/** The page of an address, without its fragment: moving between fragments of one page never leaves it. */
function pageOf(): string {
  return location.pathname + location.search;
}

function entryIndex(state: unknown): number | null {
  const idx = state && typeof state === 'object' ? (state as CameFrom).idx : undefined;
  return typeof idx === 'number' && Number.isInteger(idx) ? idx : null;
}

let here = entryIndex(history.state) ?? 0;
let herePage = pageOf();
if (entryIndex(history.state) === null) history.replaceState({ ...cameFrom(), idx: here }, '');
/** What the current entry remembers, for an entry the browser adds after it. */
let hereState: CameFrom = cameFrom();

/** The entry a refused Back or Forward is returning to, until its `popstate` arrives (or a moment passes). */
let restoring: { idx: number; token: number } | null = null;
let restoreToken = 0;

addEventListener('popstate', (e) => {
  let to = entryIndex(e.state);
  if (restoring) {
    const expected = restoring.idx;
    restoring = null;
    if (to === expected) {
      e.stopImmediatePropagation();
      return;
    }
  }
  if (to === null) {
    // A new entry the browser made for a fragment of this page: it follows the entry the owner was on.
    to = here + 1;
    history.replaceState({ ...hereState, depth: (hereState.depth ?? 0) + 1, idx: to }, '');
  }
  if (to === here || pageOf() === herePage || confirmLeave()) {
    here = to;
    herePage = pageOf();
    hereState = cameFrom();
    return;
  }
  e.stopImmediatePropagation();
  const token = ++restoreToken;
  restoring = { idx: here, token };
  // If the browser cannot go there, no `popstate` comes; do not let the flag swallow a later one.
  afterDelay(() => {
    if (restoring?.token === token) restoring = null;
  }, 1000);
  history.go(here - to);
});

export function navigate(to: string, replace = false): void {
  if (to === location.pathname + location.search + location.hash) return;
  if (!replace && !confirmLeave()) return;
  if (replace) replaceUrl(to);
  else {
    const current = location.pathname + location.search + location.hash;
    const samePage = new URL(to, location.href).pathname === location.pathname;
    const prev = cameFrom();
    here += 1;
    const state: CameFrom = samePage
      ? { ...prev, depth: (prev.depth ?? 0) + 1, idx: here }
      : { from: current, fromTitle: currentTitle(), depth: 1, idx: here };
    history.pushState(state, '', to);
    herePage = pageOf();
    hereState = state;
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
