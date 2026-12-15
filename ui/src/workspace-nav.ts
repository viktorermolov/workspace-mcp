import { WORKSPACE_NAV_ICONS } from './workspace-nav-icons.ts';

/**
 * One list of destinations for the sidebar, the phone tab bar, More and Settings (redesign spec 2.1–2.3).
 * Every label equals the `h1` of the page it opens (#365). A destination is listed only once its page exists.
 */
export type WorkspaceDestination = { href: string; label: string; icon: string; description?: string; also?: string[] };

export const HOME: WorkspaceDestination = { href: '/', label: 'Home', icon: WORKSPACE_NAV_ICONS.home };
export const INBOX: WorkspaceDestination = { href: '/inbox', label: 'Inbox', icon: WORKSPACE_NAV_ICONS.inbox };
export const PROJECTS: WorkspaceDestination = {
  href: '/projects',
  label: 'Projects',
  icon: WORKSPACE_NAV_ICONS.projects,
  // A project's version history. Role history belongs to Team, document and rules history to Documents.
  also: ['/history/project'],
};
export const TASKS: WorkspaceDestination = {
  href: '/tasks',
  label: 'Tasks',
  icon: WORKSPACE_NAV_ICONS.tasks,
  description: 'Every task, with plain filters',
  // A task's version history, opened from the task page (#368).
  also: ['/history/task'],
};
export const TEAM: WorkspaceDestination = {
  href: '/team',
  label: 'Team',
  icon: WORKSPACE_NAV_ICONS.team,
  // Agent and role pages with a role's version history.
  also: ['/agents', '/roles', '/history/role'],
};
export const ROUTINES: WorkspaceDestination = {
  href: '/routines', label: 'Routines', icon: WORKSPACE_NAV_ICONS.routines, description: 'Scheduled work and its last runs',
  also: ['/history/routine'],
};
export const DOCUMENTS: WorkspaceDestination = {
  href: '/documents',
  label: 'Documents',
  icon: WORKSPACE_NAV_ICONS.documents,
  description: 'Working rules, role instructions and documents',
  // Working rules and the version history of documents and rules.
  also: ['/rules', '/history/document', '/history/rules'],
};
/** Personal (spec 3.12, #442): on the desktop sidebar after Documents; on a phone it is a More row and a Home card. */
export const PERSONAL: WorkspaceDestination = {
  href: '/personal', label: 'Personal', icon: WORKSPACE_NAV_ICONS.personal, description: 'Personal matters your assistant handles',
};
export const ACTIVITY: WorkspaceDestination = {
  href: '/activity', label: 'Activity', icon: WORKSPACE_NAV_ICONS.activity, description: 'Everything that changed, and who did it',
};
export const SETTINGS: WorkspaceDestination = {
  href: '/settings', label: 'Settings', icon: WORKSPACE_NAV_ICONS.settings, description: 'Platforms, agent access, backups, sign-in',
};

/** Phone only: the rows of More, and the pages under it for the active tab. */
export const MORE_ROWS: WorkspaceDestination[] = [TASKS, PERSONAL, ROUTINES, DOCUMENTS, ACTIVITY, SETTINGS];
export const MORE: WorkspaceDestination = {
  href: '/more',
  label: 'More',
  icon: WORKSPACE_NAV_ICONS.more,
  also: MORE_ROWS.flatMap((row) => [row.href, ...(row.also ?? [])]),
};

/** Desktop sidebar (1280): primary destinations, then Activity and Settings below a rule. */
export const DESKTOP_NAV: WorkspaceDestination[] = [HOME, INBOX, PROJECTS, TASKS, TEAM, ROUTINES, DOCUMENTS, PERSONAL];
export const DESKTOP_NAV_SECONDARY: WorkspaceDestination[] = [ACTIVITY, SETTINGS];

/** Phone tab bar (375). Tasks is the first row of More (owner decision, 2026-12-08). */
export const MOBILE_TABS: WorkspaceDestination[] = [HOME, INBOX, PROJECTS, TEAM, MORE];

/** Settings subpages, in the order of the Settings index (spec 3.15). */
export const SETTINGS_PAGES: WorkspaceDestination[] = [
  { href: '/settings/platforms', label: 'Platforms', icon: WORKSPACE_NAV_ICONS.platforms, description: 'AI platforms with access, and their agents' },
  { href: '/settings/access', label: 'Agent access', icon: WORKSPACE_NAV_ICONS.access, description: 'Orchestrator, task assignment and role checks' },
  { href: '/settings/github', label: 'GitHub', icon: WORKSPACE_NAV_ICONS.github, description: 'Read-only mirror of issues' },
  { href: '/settings/webhooks', label: 'Webhooks', icon: WORKSPACE_NAV_ICONS.webhooks, description: 'Wake agents on changes' },
  { href: '/settings/data', label: 'Export and backups', icon: WORKSPACE_NAV_ICONS.data, description: 'Your data, in readable form' },
  { href: '/settings/passkeys', label: 'Passkeys', icon: WORKSPACE_NAV_ICONS.passkeys, description: 'How you sign in' },
];

export function withinPath(path: string, href: string): boolean {
  return path === href || (href !== '/' && path.startsWith(`${href}/`));
}

export function isNavActive(path: string, destination: WorkspaceDestination): boolean {
  return withinPath(path, destination.href) || !!destination.also?.some((href) => withinPath(path, href));
}

/** Old paths that now open a page under a new path. Only paths whose destination exists are listed. */
const MOVED: Record<string, string> = {
  '/agents': '/team',
  // The Team map page was folded into Team (spec 2.4): its platforms are Team's Agents, its tree is the Roles list.
  '/map': '/team',
  '/connections': '/settings/platforms',
  '/github': '/settings/github',
  '/webhooks': '/settings/webhooks',
  '/data': '/settings/data',
  '/passkeys': '/settings/passkeys',
  // The log became Activity (spec 3.13, #449); the query (an item's history) is kept.
  '/log': '/activity',
};

/**
 * The Inbox's old addresses (spec 2.1, #370): the Approvals pages `/changes` and `/reviews`, and the Inbox's own
 * tabs and status chips from before it became one page. Changes open the Other changes section (`#changes`); a
 * review thread keeps its `#<comment id>`; resolved threads open `/inbox/resolved`.
 */
function inboxRedirect(path: string, query: URLSearchParams, hash: string): string | null {
  if (path !== '/changes' && path !== '/reviews' && path !== '/inbox') return null;
  const tab = query.get('tab');
  const status = query.get('status');
  const changes = path === '/changes' || tab === 'changes' || tab === 'feed' || hash.startsWith('#change-');
  if (changes) return '/inbox#changes';
  if (status === 'resolved') return `/inbox/resolved${hash}`;
  if (path === '/inbox' && !tab && !status) return null;
  return `/inbox${hash}`;
}

/**
 * The Reading pages before #443: each text is read on its own page now. `/read` opens Documents, and a read
 * page opens the rules, role, project or document page; the query (`?v=` for a version) and fragment are kept.
 */
const READ_PAGES: Record<string, string> = { rules: '/rules', role: '/roles', project: '/projects', document: '/documents' };

function readRedirect(path: string): string | null {
  if (path === '/read') return '/documents';
  const m = path.match(/^\/read\/(rules|role|project|document)(?:\/([^/]+))?$/);
  if (!m) return null;
  const [, kind, id] = m;
  if (!id) return kind === 'rules' ? '/rules' : null;
  return `${READ_PAGES[kind!]}/${id}`;
}

/**
 * The Documents hub's filter before #443 (`/documents?filter=documents|rules|instructions`) is the Type
 * filter now: the same three values open the same list under `?type=`, and any other value is dropped. A
 * `type` already in the address wins. `archived=1` meant the same then and is kept.
 */
function documentsRedirect(path: string, query: URLSearchParams, hash: string): string | null {
  if (path !== '/documents' || !query.has('filter')) return null;
  const filter = query.get('filter');
  query.delete('filter');
  if (!query.has('type') && (filter === 'documents' || filter === 'rules' || filter === 'instructions')) query.set('type', filter);
  return `/documents${query.size ? `?${query}` : ''}${hash}`;
}

/** Views of the Tasks page before it became one list (#368). */
const OLD_TASK_VIEWS = ['list', 'kanban', 'board', 'dependencies', 'graph'];

/**
 * The Tasks page's old addresses (spec 3.5, #368). "Mine" (`?mine=1`, `?scope=mine`) is the Inbox's
 * "Tasks for you" now. The Kanban and Dependencies views are gone: their filters are kept, and since both
 * showed every status, an address without a status opens "All statuses". "Open and in progress" (`active`)
 * and `open` are the default "Open". A task's old Checklist tab opens the task at `#checklist`.
 */
function tasksRedirect(path: string, query: URLSearchParams, hash: string): string | null {
  if (path.startsWith('/tasks/')) {
    const tab = query.get('tab');
    if (tab === null) return null;
    query.delete('tab');
    return `${path}${query.size ? `?${query}` : ''}${tab === 'checklist' ? '#checklist' : hash}`;
  }
  if (path !== '/tasks') return null;
  if (query.get('mine') === '1' || query.get('scope') === 'mine') return '/inbox';
  const view = query.get('view');
  const status = query.get('status');
  const old = query.has('view') || query.has('focus') || query.has('mine') || query.has('scope') || status === 'active' || status === 'open';
  if (!old) return null;
  for (const key of ['view', 'focus', 'mine', 'scope']) query.delete(key);
  if (status === 'active' || status === 'open') query.delete('status');
  else if (!status && view && OLD_TASK_VIEWS.includes(view) && view !== 'list') query.set('status', 'all');
  return `/tasks${query.size ? `?${query}` : ''}${hash}`;
}

/**
 * Where an old bookmark now lives, or null when the path is current. Query and fragment are kept, except
 * for the Inbox's old addresses (`inboxRedirect`), the Tasks page's old views (`tasksRedirect`), the Documents
 * hub's old filter (`documentsRedirect`) and the Roles
 * list (`/roles`, `/agents?tab=roles`, `/team?tab=roles`), which opens Team at `#roles`. Agent and role
 * pages (`/agents/:slug`, `/roles/:slug`) keep their paths. The Reading pages (`/read…`) open the text's own page.
 */
export function redirectFor(path: string, search: string, hash: string): string | null {
  const query = new URLSearchParams(search);
  const inbox = inboxRedirect(path, query, hash);
  if (inbox !== null) return inbox;
  const tasks = tasksRedirect(path, query, hash);
  if (tasks !== null) return tasks;
  const documents = documentsRedirect(path, query, hash);
  if (documents !== null) return documents;
  if (path === '/roles' || ((path === '/agents' || path === '/team') && query.get('tab') === 'roles')) {
    query.delete('tab');
    return `/team${query.size ? `?${query}` : ''}#roles`;
  }
  const to = MOVED[path] ?? readRedirect(path);
  if (!to) return null;
  return `${to}${query.size ? `?${query}` : ''}${hash}`;
}

/** The page a back link falls back to when the owner opened a page directly, labelled with its title. */
const BACK_LABELS: Record<string, string> = {
  '/': 'Home',
  '/inbox': 'Inbox',
  '/inbox/resolved': 'Resolved threads',
  '/projects': 'Projects',
  '/tasks': 'Tasks',
  '/team': 'Team',
  '/routines': 'Routines',
  '/documents': 'Documents',
  '/personal': 'Personal',
  '/rules': 'Working rules',
  '/activity': 'Activity',
  '/settings': 'Settings',
  '/more': 'More',
  '/search': 'Search',
};

/** Every destination, most specific first, for naming the section a page belongs to. */
const SECTIONS: WorkspaceDestination[] = [...SETTINGS_PAGES, ...DESKTOP_NAV, ...DESKTOP_NAV_SECONDARY, MORE];

/**
 * The label of a back link to `href`: the title of a known list page, or else the destination the page
 * belongs to ("‹ Projects" for a project, "‹ Team" for a role). Never empty, so a back link always
 * names its parent (redesign spec, section 3 conventions).
 */
export function backLabelFor(href: string): string {
  const path = href.split(/[?#]/)[0]!;
  const known = BACK_LABELS[path];
  if (known) return known;
  // Every interface path belongs to a destination; "Back" only guards against a path no route has.
  return SECTIONS.find((destination) => isNavActive(path, destination))?.label ?? 'Back';
}
