import { NavigationIcon as Icon, SearchIcon } from './navigation-icons.tsx';
import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { api, ApiError, post, setUnauthorizedHandler } from './api.ts';
import { match, navigate, onLinkClick, useLocation } from './router.ts';
import { AgentsSettingsScreen, applyTheme, ConnectionsScreen, DataScreen, getTheme, GitHubScreen, LogScreen, MoreScreen, PasskeysScreen, SettingsScreen, StuckTasksScreen, WebhooksScreen } from './screens/admin.tsx';
import { ConsentScreen, LoginScreen, SetupScreen } from './screens/auth.tsx';
import { DocumentScreen, HistoryScreen, RoleScreen, RulesScreen } from './screens/content.tsx';
import { ProjectDocumentsScreen, ProjectScreen, ProjectsScreen } from './screens/projects.tsx';
import { DocumentsScreen } from './screens/documents.tsx';
import { InboxScreen, ResolvedThreadsScreen } from './screens/inbox.tsx';
import { onInboxChanged } from './inbox-events.ts';
import { startOwnerLive, useLiveRefresh } from './live.ts';
import { registerOwnerWorker } from './notifications.ts';
import { AgentActivityScreen, AgentScreen, AgentTasksScreen } from './screens/agent.tsx';
import { TeamScreen } from './screens/team.tsx';
import { HomeScreen } from './screens/home.tsx';
import { PersonalScreen } from './screens/personal.tsx';
import { SearchScreen, SearchShortcut } from './screens/search.tsx';
import { TaskScreen, TasksScreen } from './screens/tasks.tsx';
import { Alert, Button, Page } from './ui.tsx';
import { SHELL_ICON } from './shell-icons.ts';
import { DESKTOP_NAV, DESKTOP_NAV_SECONDARY, HOME, INBOX, isNavActive, MOBILE_TABS, newTaskHref, redirectFor, type WorkspaceDestination } from './workspace-nav.ts';
import './styles.css';

applyTheme(getTheme());

const STANDALONE = ['/setup', '/login', '/consent'];

type Route = [string, (p: Record<string, string>, refresh: () => void) => preact.JSX.Element];
const ROUTES: Route[] = [
  ['/', () => <HomeScreen />],
  ['/inbox', (_p, refresh) => <InboxScreen onChanged={refresh} />],
  ['/inbox/resolved', (_p, refresh) => <ResolvedThreadsScreen onChanged={refresh} />],
  ['/search', () => <SearchScreen />],
  ['/tasks', () => <TasksScreen />],
  ['/tasks/:id', (p) => <TaskScreen key={p.id} id={p.id!} />],
  ['/projects', () => <ProjectsScreen />],
  ['/projects/:id/documents', (p) => <ProjectDocumentsScreen key={p.id} id={p.id!} />],
  ['/projects/:id', (p) => <ProjectScreen key={p.id} id={p.id!} />],
  ['/personal', () => <PersonalScreen />],
  ['/documents', () => <DocumentsScreen />],
  ['/documents/:id', (p) => <DocumentScreen key={p.id} id={p.id!} />],
  ['/team', () => <TeamScreen />],
  ['/roles/:id', (p) => <RoleScreen key={p.id} id={p.id!} />],
  ['/agents/:id/tasks', (p) => <AgentTasksScreen key={p.id} id={p.id!} />],
  ['/agents/:id/activity', (p) => <AgentActivityScreen key={p.id} id={p.id!} />],
  ['/agents/:id', (p) => <AgentScreen key={p.id} id={p.id!} />],
  ['/rules', () => <RulesScreen />],
  ['/rules/:id', (p) => <RulesScreen key={p.id} id={p.id!} />],
  ['/history/rules', () => <HistoryScreen type="rules" />],
  ['/history/:type/:id', (p) => <HistoryScreen key={`${p.type}/${p.id}`} type={p.type as 'rules' | 'role' | 'project' | 'document' | 'task'} id={p.id!} />],
  ['/activity', () => <LogScreen key={location.search} />],
  ['/settings', () => <SettingsScreen />],
  ['/settings/platforms', () => <ConnectionsScreen />],
  ['/settings/agents', () => <AgentsSettingsScreen />],
  ['/settings/stuck', () => <StuckTasksScreen />],
  ['/settings/github', () => <GitHubScreen />],
  ['/settings/webhooks', () => <WebhooksScreen />],
  ['/settings/data', () => <DataScreen />],
  ['/settings/passkeys', () => <PasskeysScreen />],
  ['/more', () => <MoreScreen />],
];

function NavLink({ item, path, badge, description }: { item: WorkspaceDestination; path: string; badge?: preact.JSX.Element | null; description?: string }) {
  const on = isNavActive(path, item);
  const inbox = item.href === INBOX.href || item.href === HOME.href && !!badge;
  return (
    <a href={item.href} class={on ? 'on' : ''} aria-current={on ? 'page' : undefined} aria-description={inbox ? description : undefined}>
      <Icon d={item.icon} />
      <span>{item.label}</span>
      {inbox && badge}
    </a>
  );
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
  // The badge is the Inbox "Needs you" count, computed by the server (spec 2.5).
  const [unread, setUnread] = useState(0);
  const refresh = () => {
    api<{ count: number }>('/inbox/count')
      .then((r) => setUnread(r.count))
      .catch(() => undefined);
  };

  // Old bookmarks open the page's new address (spec 2.1); on a wide screen More is Settings (spec 3.16).
  const redirect = redirectFor(path, location.search, location.hash)
    ?? (path === '/more' && window.matchMedia('(min-width: 900px)').matches ? '/settings' : null);
  useEffect(() => {
    if (redirect) navigate(redirect, true);
  }, [redirect]);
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
  useEffect(() => onInboxChanged(refresh), []);
  useEffect(() => {
    if (!authed) return;
    void registerOwnerWorker().catch(() => undefined);
    return startOwnerLive();
  }, [authed]);
  useLiveRefresh(refresh, authed);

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

  const pendingDescription = unread ? `${unread > 99 ? '99 or more' : unread} pending ${unread === 1 ? 'item' : 'items'}` : undefined;
  const badge = unread > 0 ? <span class="count" aria-hidden="true">{unread > 99 ? '99+' : unread}</span> : null;

  let screen: preact.JSX.Element | null = null;
  if (redirect) screen = <p class="muted loading" role="status">Opening…</p>;
  else for (const [pattern, view] of ROUTES) {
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
          {DESKTOP_NAV.map((t) => <NavLink key={t.href} item={t} path={path} badge={t.href === INBOX.href ? badge : null} description={pendingDescription} />)}
          <div class="side-rule" role="presentation" />
          {DESKTOP_NAV_SECONDARY.map((t) => <NavLink key={t.href} item={t} path={path} />)}
        </div>
        <a class="owner-card" href="/settings/passkeys" aria-label={`Account security for ${ownerName}`}>
          <OwnerAvatar name={ownerName} />
          <span class="owner-card-details"><strong>{ownerName}</strong>{ownerName !== 'Owner' && <small>Owner</small>}</span>
        </a>
      </nav>
      <header class="desktop-topbar">
        <a href="/search" class={`workspace-search-entry${path === '/search' ? ' on' : ''}`} aria-label="Search" aria-current={path === '/search' ? 'page' : undefined} aria-keyshortcuts="Control+k Meta+k">
          <SearchIcon /> <span class="workspace-search-placeholder">Search tasks, projects, documents…</span> <kbd aria-hidden="true">⌘K / Ctrl K</kbd>
        </a>
        <a href={INBOX.href} class={`topbar-bell${isNavActive(path, INBOX) ? ' on' : ''}`} aria-label="Inbox" aria-description={pendingDescription}>
          <Icon d={SHELL_ICON.bell} />{badge}
        </a>
        <a href="/settings/passkeys" class="topbar-owner" aria-label="Account security"><OwnerAvatar name={ownerName} /></a>
      </header>
      <main id="main" class="main">
        {screen ?? (
          <Page title="Not found">
            <p>
              This page does not exist. <a href="/">Go to Home</a>
            </p>
          </Page>
        )}
      </main>
      <nav class="tabbar" aria-label="Main">
        {MOBILE_TABS.slice(0, 2).map((t) => <NavLink key={t.href} item={t} path={path}
          badge={t.href === HOME.href ? badge : null} description={pendingDescription} />)}
        <button type="button" aria-label="New task" class="tab-create" onClick={() => navigate(newTaskHref(location.pathname, location.search))}>
          <span aria-hidden="true" class="tab-create-icon">+</span><span>New</span>
        </button>
        {MOBILE_TABS.slice(2).map((t) => <NavLink key={t.href} item={t} path={path} />)}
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
