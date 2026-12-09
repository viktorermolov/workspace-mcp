import { OUTLINED_NAV_ICONS } from './workspace-nav-icons.ts';

export { WORKSPACE_NAV_ICONS } from './workspace-nav-icons.ts';

export function NavigationIcon({ d, outlined = OUTLINED_NAV_ICONS.has(d) }: { d: string; outlined?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
      <path d={d} fill="currentColor" fill-rule={outlined ? 'evenodd' : undefined} />
    </svg>
  );
}

export function SearchIcon() {
  return <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
    <circle cx="10.8" cy="10.8" r="5.8" /><path d="m15.3 15.3 4 4" />
  </svg>;
}
