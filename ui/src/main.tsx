import { NavigationIcon as Icon, WORKSPACE_NAV_ICONS, SearchIcon } from './navigation-icons.tsx';
import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { api, ApiError, post, setUnauthorizedHandler } from './api.ts';
import { match, navigate, onLinkClick, useLocation } from './router.ts';
import { applyTheme, ConnectionsScreen, DataScreen, getTheme, GitHubScreen, LogScreen, MoreScreen, PasskeysScreen, WebhooksScreen } from './screens/admin.tsx';
import { ConsentScreen, LoginScreen, SetupScreen } from './screens/auth.tsx';
import { DocumentScreen, HistoryScreen, ProjectDocumentsScreen, ProjectScreen, ProjectsScreen, RoleScreen, RulesScreen } from './screens/content.tsx';
import { ReadIndex, ReadItem } from './screens/read.tsx';
import { ApprovalsScreen, LegacyReviewsRedirect } from './screens/approvals.tsx';
import { AgentActivityScreen, AgentScreen, AgentTasksScreen } from './screens/agent.tsx';
import { AgentsAndRolesScreen } from './screens/agents.tsx';
import { RoutinesScreen } from './screens/routines.tsx';
import { OverviewScreen } from './screens/overview.tsx';
import { MapScreen } from './screens/map.tsx';
import { SearchScreen, SearchShortcut } from './screens/search.tsx';
import { TaskScreen, TasksScreen } from './screens/tasks.tsx';
import { Alert, Button } from './ui.tsx';
import { SHELL_ICON } from './shell-icons.ts';
import './styles.css';

applyTheme(getTheme());

const STANDALONE = ['/setup', '/login', '/consent'];

type Route = [string, (p: Record<string, string>, refresh: () => void) => preact.JSX.Element];
const ROUTES: Route[] = [
  ['/', () => <OverviewScreen />],
  ['/map', () => <MapScreen />],
  ['/search', () => <SearchScreen />],
  ['/tasks', () => <TasksScreen />],
  ['/tasks/:id', (p) => <TaskScreen key={p.id} id={p.id!} />],
  ['/projects', () => <ProjectsScreen />],
  ['/projects/:id/documents', (p) => <ProjectDocumentsScreen key={p.id} id={p.id!} />],
  ['/projects/:id', (p) => <ProjectScreen key={p.id} id={p.id!} />],
  ['/documents/:id', (p) => <DocumentScreen key={p.id} id={p.id!} />],
  ['/agents', () => <AgentsAndRolesScreen />],
  ['/roles', () => <AgentsAndRolesScreen />],
  ['/roles/:id', (p) => <RoleScreen key={p.id} id={p.id!} />],
  ['/agents/:id/tasks', (p) => <AgentTasksScreen key={p.id} id={p.id!} />],
  ['/agents/:id/activity', (p) => <AgentActivityScreen key={p.id} id={p.id!} />],
  ['/agents/:id', (p) => <AgentScreen key={p.id} id={p.id!} />],
  ['/rules', () => <RulesScreen />],
  ['/read', () => <ReadIndex />],
  ['/read/rules', () => <ReadItem type="rules" />],
  ['/read/rules/:id', (p) => <ReadItem key={`rules/${p.id}`} type="rules" id={p.id} />],
  ['/read/role/:id', (p) => <ReadItem key={`role/${p.id}`} type="role" id={p.id!} />],
  ['/read/project/:id', (p) => <ReadItem key={`project/${p.id}`} type="project" id={p.id!} />],
  ['/read/document/:id', (p) => <ReadItem key={`document/${p.id}`} type="document" id={p.id!} />],
  ['/reviews', () => <LegacyReviewsRedirect />],
  ['/routines', () => <RoutinesScreen />],
  ['/routines/:id', (p) => <RoutinesScreen key={p.id} id={p.id!} />],
  ['/history/rules', () => <HistoryScreen type="rules" />],
  ['/history/:type/:id', (p) => <HistoryScreen key={`${p.type}/${p.id}`} type={p.type as 'rules' | 'role' | 'project' | 'document'} id={p.id!} />],
  ['/changes', (_p, refresh) => <ApprovalsScreen onReviewed={refresh} />],
  ['/github', () => <GitHubScreen />],
  ['/log', () => <LogScreen key={location.search} />],
  ['/connections', () => <ConnectionsScreen />],
  ['/webhooks', () => <WebhooksScreen />],
  ['/data', () => <DataScreen />],
  ['/passkeys', () => <PasskeysScreen />],
  ['/more', () => <MoreScreen />],
];

type Destination = { href: string; label: string; icon: string; also?: string[] };
const OVERVIEW: Destination = { href: '/', label: 'Overview', icon: WORKSPACE_NAV_ICONS.overview };
const TASKS: Destination = { href: '/tasks', label: 'Tasks', icon: WORKSPACE_NAV_ICONS.tasks };
const ROUTINES: Destination = { href: '/routines', label: 'Routines', icon: WORKSPACE_NAV_ICONS.routines };
const CHANGES: Destination = { href: '/changes', label: 'Changes', icon: WORKSPACE_NAV_ICONS.changes, also: ['/reviews'] };
const PROJECTS: Destination = { href: '/projects', label: 'Projects', icon: WORKSPACE_NAV_ICONS.projects, also: ['/documents', '/history'] };
const MORE: Destination = { href: '/more', label: 'More', icon: WORKSPACE_NAV_ICONS.more,
  also: ['/map', '/projects', '/documents', '/history', '/roles', '/agents', '/rules', '/read', '/github', '/log', '/connections', '/webhooks', '/data', '/passkeys'] };
const TABS = [OVERVIEW, TASKS, ROUTINES, CHANGES, MORE];
const DESKTOP = [OVERVIEW, TASKS, PROJECTS, ROUTINES, CHANGES];
const GROUPS = [
  ['Content', [['/agents', 'Agents & roles', WORKSPACE_NAV_ICONS.roles], ['/rules', 'Working rules', SHELL_ICON.rules],
    ['/read', 'Reading', SHELL_ICON.reading]]],
  ['Settings', [['/github', 'GitHub issues', SHELL_ICON.issues], ['/connections', 'Platforms', SHELL_ICON.platforms],
    ['/webhooks', 'Webhooks', SHELL_ICON.webhooks], ['/log', 'Log', SHELL_ICON.log],
    ['/data', 'Export and backups', SHELL_ICON.data], ['/passkeys', 'Passkeys', SHELL_ICON.passkeys]]],
] as const;

function within(path: string, href: string): boolean {
  return path === href || (href !== '/' && path.startsWith(`${href}/`));
}
function groupActive(path: string, href: string): boolean {
  return within(path, href) || (href === '/agents' && within(path, '/roles'));
}
function isActive(path: string, t: Destination): boolean {
  return within(path, t.href) || !!t.also?.some((href) => within(path, href));
}

function OwnerAvatar({ name }: { name: string }) {
  const initials = name.split(/\s+/).slice(0, 2).map((word) => Array.from(word)[0]).join('').toLocaleUpperCase();
  return <span class="owner-avatar" aria-hidden="true">{initials}</span>;
}

function Shell({ path }: { path: string }) {
  const [ownerName, setOwnerName] = useState<string | null>(null);
  const authed = ownerName !== null;
  const [bootError, setBootError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [pending, setPending] = useState(0);
  const [reviews, setReviews] = useState(0);
  const refresh = () => {
    api<{ items: unknown[]; has_more: boolean }>('/changes')
      .then((r) => setPending(r.has_more ? 100 : r.items.length))
      .catch(() => undefined);
    api<{ open: number; answered: number }>('/reviews/counts')
      .then((r) => setReviews(r.open + r.answered))
      .catch(() => undefined);
  };

  useEffect(() => {
    setBootError(null);
    api<{ name: string }>('/me')
      .then(({ name }) => {
        setOwnerName(name?.trim() || 'Owner');
        void post('/visit').catch(() => undefined);
        void refresh();
      })
      .catch((e: unknown) => {
        // A 401 already sends the owner to the sign-in page. Anything else (the server restarting, a proxy
        // error, no network) is shown with a way to try again instead of an endless "Loading…".
        if (e instanceof ApiError && e.status === 401) return;
        setBootError(e instanceof ApiError ? e.message : 'Could not reach the server.');
      });
  }, [attempt]);
  useEffect(() => {
    if (authed) void refresh();
  }, [path, authed]);

  if (!authed && bootError)
    return (
      <div class="boot">
        <Alert>The workspace could not be loaded: {bootError}</Alert>
        <Button kind="primary" onClick={() => setAttempt((n) => n + 1)}>
          Try again
        </Button>
      </div>
    );
  if (ownerName === null) return (
    <div class="boot boot-loading" role="status">
      <p class="muted loading">Loading…</p>
      <div class="boot-skeleton" aria-hidden="true"><span /><span /></div>
    </div>
  );

  const unread = pending + reviews;
  const pendingDescription = unread ? `${unread > 99 ? '99 or more' : unread} pending ${unread === 1 ? 'item' : 'items'}` : undefined;
  const badge = unread > 0 ? <span class="count" aria-hidden="true">{unread > 99 ? '99+' : unread}</span> : null;

  let screen: preact.JSX.Element | null = null;
  for (const [pattern, view] of ROUTES) {
    const p = match(pattern, path);
    if (p) {
      screen = view(p, refresh);
      break;
    }
  }
  return (
    <div class="shell">
      <SearchShortcut />
      <a class="skip" href="#main">
        Skip to content
      </a>
      <nav class="sidebar" aria-label="Main">
        <a class="side-brand" href="/">
          <svg class="side-mark" aria-hidden="true" width="28" height="28" viewBox="0 0 64 64">
            <rect width="64" height="64" rx="14" fill="var(--accent)" />
            <g fill="none" stroke="var(--accent-text)" stroke-width="5" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="20" cy="22" r="6" /><circle cx="44" cy="22" r="6" /><circle cx="32" cy="44" r="6" />
              <path d="M24 27l5 12M40 27l-5 12M26 22h12" />
            </g>
          </svg> Workspace
        </a>
        <div class="sidebar-links">
          {DESKTOP.map((t) => (
            <a key={t.href} href={t.href} class={isActive(path, t) ? 'on' : ''} aria-current={isActive(path, t) ? 'page' : undefined} aria-description={t.href === CHANGES.href ? pendingDescription : undefined}>
              <Icon d={t.icon} /> {t.label}
              {t.href === CHANGES.href && badge}
            </a>
          ))}
          {GROUPS.map(([title, entries]) => (
            <div key={title}>
              <div class="side-group">{title}</div>
              {entries.map(([href, label, icon]) => (
                <a key={href} href={href} class={groupActive(path, href) ? 'on' : ''} aria-current={groupActive(path, href) ? 'page' : undefined}>
                  <Icon d={icon} outlined={href !== '/agents'} /> {label}
                </a>
              ))}
            </div>
          ))}
          <a href="/more" class={within(path, '/more') || within(path, '/map') ? 'on' : ''} aria-current={path === '/more' ? 'page' : undefined}>
            <Icon d={MORE.icon} /> More
          </a>
        </div>
        <a class="owner-card" href="/passkeys" aria-label={`Account security for ${ownerName}`}>
          <OwnerAvatar name={ownerName} />
          <span class="owner-card-details"><strong>{ownerName}</strong>{ownerName !== 'Owner' && <small>Owner</small>}</span>
        </a>
      </nav>
      <header class="desktop-topbar">
        <a href="/search" class={`workspace-search-entry${path === '/search' ? ' on' : ''}`} aria-current={path === '/search' ? 'page' : undefined} aria-keyshortcuts="Control+k Meta+k">
          <SearchIcon /> Search <kbd aria-hidden="true">⌘ / Ctrl K</kbd>
        </a>
        <a href="/changes" class="topbar-bell" aria-label="Notifications" aria-description={pendingDescription}>
          <Icon d={SHELL_ICON.bell} outlined />{badge}
        </a>
        <a href="/passkeys" class="topbar-owner" aria-label="Account security"><OwnerAvatar name={ownerName} /></a>
      </header>
      <main id="main" class="main">
        {path !== '/search' && <div class="workspace-search-mobile">
          <a href="/search" class="workspace-search-entry"><SearchIcon /> Search</a>
        </div>}
        {screen ?? (
          <section class="page">
            <h1>Not found</h1>
            <p>
              This page does not exist. <a href="/">Go to Overview</a>
            </p>
          </section>
        )}
      </main>
      <nav class="tabbar" aria-label="Main">
        {TABS.map((t) => (
          <a key={t.href} href={t.href} class={isActive(path, t) ? 'on' : ''} aria-current={isActive(path, t) ? 'page' : undefined} aria-description={t.href === CHANGES.href ? pendingDescription : undefined}>
            <Icon d={t.icon} />
            <span>{t.label}</span>
            {t.href === CHANGES.href && badge}
          </a>
        ))}
      </nav>
    </div>
  );
}

function App() {
  const { path } = useLocation();
  useEffect(() => {
    setUnauthorizedHandler(() => {
      if (!STANDALONE.includes(location.pathname)) navigate(`/login?next=${encodeURIComponent(location.pathname + location.search)}`, true);
    });
  }, []);
  if (path === '/setup') return <SetupScreen />;
  if (path === '/login') return <LoginScreen key={location.search} />;
  if (path === '/consent') return <ConsentScreen />;
  return <Shell key="shell" path={path} />;
}

document.addEventListener('click', onLinkClick);
render(<App />, document.getElementById('app')!);
