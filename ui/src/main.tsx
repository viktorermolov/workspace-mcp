import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { api, ApiError, post, setUnauthorizedHandler } from './api.ts';
import { match, navigate, onLinkClick, useLocation } from './router.ts';
import { applyTheme, ConnectionsScreen, DataScreen, getTheme, GitHubScreen, LogScreen, MoreScreen, PasskeysScreen, WebhooksScreen } from './screens/admin.tsx';
import { ConsentScreen, LoginScreen, SetupScreen } from './screens/auth.tsx';
import { DocumentScreen, HistoryScreen, ProjectDocumentsScreen, ProjectScreen, ProjectsScreen, RoleScreen, RolesScreen, RulesScreen } from './screens/content.tsx';
import { ReadIndex, ReadItem } from './screens/read.tsx';
import { ApprovalsScreen, LegacyReviewsRedirect } from './screens/approvals.tsx';
import { AgentActivityScreen, AgentScreen, AgentTasksScreen } from './screens/agent.tsx';
import { RoutinesScreen } from './screens/routines.tsx';
import { OverviewScreen } from './screens/overview.tsx';
import { MapScreen } from './screens/map.tsx';
import { SearchIcon, SearchScreen, SearchShortcut } from './screens/search.tsx';
import { TaskScreen, TasksScreen } from './screens/tasks.tsx';
import { Alert, Button } from './ui.tsx';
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
  ['/roles', () => <RolesScreen />],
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
const OVERVIEW: Destination = { href: '/', label: 'Overview', icon: 'M3 3h8v8H3zm10 0h8v8h-8zM3 13h8v8H3zm10 0h8v8h-8z' };
const TASKS: Destination = { href: '/tasks', label: 'Tasks', icon: 'M4 5h3v3H4v-3Zm5 .5h11v2H9v-2ZM4 10.5h3v3H4v-3Zm5 .5h11v2H9v-2Zm-5 5h3v3H4v-3Zm5 .5h11v2H9v-2Z' };
const ROUTINES: Destination = { href: '/routines', label: 'Routines', icon: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm0 2a8 8 0 1 1 0 16 8 8 0 0 1 0-16Zm-1 2h2v5.4l3.7 2.2-1 1.7-4.7-2.8V6Z' };
const CHANGES: Destination = { href: '/changes', label: 'Changes', icon: 'M12 3a9 9 0 1 1-9 9h2a7 7 0 1 0 2.05-4.95L9 9H3V3l2.64 2.64A8.97 8.97 0 0 1 12 3Zm-1 4h2v5l3.5 2.1-1 1.7L11 13V7Z', also: ['/reviews'] };
const PROJECTS: Destination = { href: '/projects', label: 'Projects', icon: 'M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6Zm2 2v10h14V8H5Z', also: ['/documents', '/history'] };
const MORE: Destination = { href: '/more', label: 'More', icon: 'M5 10a2 2 0 1 1 0 4 2 2 0 0 1 0-4Zm7 0a2 2 0 1 1 0 4 2 2 0 0 1 0-4Zm7 0a2 2 0 1 1 0 4 2 2 0 0 1 0-4Z',
  also: ['/map', '/projects', '/documents', '/history', '/roles', '/agents', '/rules', '/read', '/github', '/log', '/connections', '/webhooks', '/data', '/passkeys'] };
const TABS = [OVERVIEW, TASKS, ROUTINES, CHANGES, MORE];
const DESKTOP = [OVERVIEW, TASKS, PROJECTS, ROUTINES, CHANGES];
const GROUPS = [
  ['Content', [['/roles', 'Roles'], ['/rules', 'Working rules'], ['/read', 'Reading']]],
  ['Settings', [['/github', 'GitHub issues'], ['/connections', 'Platforms'], ['/webhooks', 'Webhooks'],
    ['/log', 'Log'], ['/data', 'Export and backups'], ['/passkeys', 'Passkeys']]],
] as const;

function within(path: string, href: string): boolean {
  return path === href || (href !== '/' && path.startsWith(`${href}/`));
}
function isActive(path: string, t: Destination): boolean {
  return within(path, t.href) || !!t.also?.some((href) => within(path, href));
}

function Icon({ d }: { d: string }) {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
      <path d={d} fill="currentColor" />
    </svg>
  );
}

function Shell({ path }: { path: string }) {
  const [authed, setAuthed] = useState(false);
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
    api('/me')
      .then(() => {
        setAuthed(true);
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
  if (!authed) return (
    <div class="boot boot-loading" role="status">
      <p class="muted loading">Loading…</p>
      <div class="boot-skeleton" aria-hidden="true"><span /><span /></div>
    </div>
  );

  const unread = pending + reviews;
  const badge = (tab: Destination) =>
    tab.href === CHANGES.href && unread > 0 ? <span class="count" aria-hidden="true">{unread > 99 ? '99+' : unread}</span> : null;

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
        <a href="/search" class={`workspace-search-entry${path === '/search' ? ' on' : ''}`} aria-current={path === '/search' ? 'page' : undefined} aria-keyshortcuts="Control+k Meta+k">
          <SearchIcon /> Search <kbd class="muted" aria-hidden="true">⌘ / Ctrl K</kbd>
        </a>
        {DESKTOP.map((t) => (
          <a key={t.href} href={t.href} class={isActive(path, t) ? 'on' : ''} aria-current={isActive(path, t) ? 'page' : undefined} aria-description={t.href === CHANGES.href && unread ? `${unread > 99 ? '99 or more' : unread} pending items` : undefined}>
            <Icon d={t.icon} /> {t.label}
            {badge(t)}
          </a>
        ))}
        {GROUPS.map(([title, entries]) => (
          <div key={title}>
            <div class="side-group">{title}</div>
            {entries.map(([href, label]) => (
              <a key={href} href={href} class={within(path, href) ? 'on' : ''} aria-current={within(path, href) ? 'page' : undefined}>{label}</a>
            ))}
          </div>
        ))}
        <a href="/more" class={within(path, '/more') || within(path, '/map') ? 'on' : ''} aria-current={path === '/more' ? 'page' : undefined}>More</a>
      </nav>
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
          <a key={t.href} href={t.href} class={isActive(path, t) ? 'on' : ''} aria-current={isActive(path, t) ? 'page' : undefined} aria-description={t.href === CHANGES.href && unread ? `${unread > 99 ? '99 or more' : unread} pending items` : undefined}>
            <Icon d={t.icon} />
            <span>{t.label}</span>
            {badge(t)}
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
