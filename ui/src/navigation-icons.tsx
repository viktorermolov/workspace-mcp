export const WORKSPACE_NAV_ICONS = {
  tasks: 'M4 5h3v3H4v-3Zm5 .5h11v2H9v-2ZM4 10.5h3v3H4v-3Zm5 .5h11v2H9v-2Zm-5 5h3v3H4v-3Zm5 .5h11v2H9v-2Z',
  routines: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm0 2a8 8 0 1 1 0 16 8 8 0 0 1 0-16Zm-1 2h2v5.4l3.7 2.2-1 1.7-4.7-2.8V6Z',
  changes: 'M12 3a9 9 0 1 1-9 9h2a7 7 0 1 0 2.05-4.95L9 9H3V3l2.64 2.64A8.97 8.97 0 0 1 12 3Zm-1 4h2v5l3.5 2.1-1 1.7L11 13V7Z',
} as const;

export function NavigationIcon({ d, outlined = false }: { d: string; outlined?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
      <path d={d} fill="currentColor" fill-rule={outlined ? 'evenodd' : undefined} />
    </svg>
  );
}
