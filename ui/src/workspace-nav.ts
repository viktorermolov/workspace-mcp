import { WORKSPACE_NAV_ICONS } from './workspace-nav-icons.ts';

export type WorkspaceDestination = { href: string; label: string; icon: string; also?: string[] };

export const OVERVIEW: WorkspaceDestination = { href: '/', label: 'Overview', icon: WORKSPACE_NAV_ICONS.overview };
export const TASKS: WorkspaceDestination = { href: '/tasks', label: 'Tasks', icon: WORKSPACE_NAV_ICONS.tasks };
export const TEAM_MAP: WorkspaceDestination = { href: '/map', label: 'Team map', icon: WORKSPACE_NAV_ICONS.map };
export const ROUTINES: WorkspaceDestination = { href: '/routines', label: 'Routines', icon: WORKSPACE_NAV_ICONS.routines };
export const CHANGES: WorkspaceDestination = { href: '/changes', label: 'Changes', icon: WORKSPACE_NAV_ICONS.changes, also: ['/reviews'] };
export const PROJECTS: WorkspaceDestination = {
  href: '/projects',
  label: 'Projects',
  icon: WORKSPACE_NAV_ICONS.projects,
  // `/documents` is the Documents & rules hub (#357); keep Projects active only for history under projects.
  also: ['/history'],
};
export const MORE: WorkspaceDestination = {
  href: '/more',
  label: 'More',
  icon: WORKSPACE_NAV_ICONS.more,
  also: [
    '/routines',
    '/projects',
    '/documents',
    '/history',
    '/roles',
    '/agents',
    '/rules',
    '/read',
    '/github',
    '/log',
    '/connections',
    '/webhooks',
    '/data',
    '/passkeys',
  ],
};

/** Primary sidebar destinations at desktop widths (1280). */
export const DESKTOP_NAV: WorkspaceDestination[] = [OVERVIEW, TASKS, PROJECTS, TEAM_MAP, ROUTINES, CHANGES];

/** Mobile tab-bar destinations at phone widths (375). Team map takes a primary slot; Routines lives under More. */
export const MOBILE_TABS: WorkspaceDestination[] = [OVERVIEW, TASKS, TEAM_MAP, CHANGES, MORE];

export function withinPath(path: string, href: string): boolean {
  return path === href || (href !== '/' && path.startsWith(`${href}/`));
}

export function isNavActive(path: string, destination: WorkspaceDestination): boolean {
  return withinPath(path, destination.href) || !!destination.also?.some((href) => withinPath(path, href));
}
