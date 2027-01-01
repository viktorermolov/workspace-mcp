import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { OUTLINED_NAV_ICONS, WORKSPACE_NAV_ICONS } from '../ui/src/workspace-nav-icons.ts';
import {
  ACTIVITY,
  backLabelFor,
  DESKTOP_NAV,
  DESKTOP_NAV_SECONDARY,
  DOCUMENTS,
  HOME,
  INBOX,
  isNavActive,
  MOBILE_TABS,
  newTaskHref,
  MORE,
  MORE_ROWS,
  PERSONAL,
  PROJECTS,
  redirectFor,
  SETTINGS,
  SETTINGS_AGENTS,
  SETTINGS_PAGES,
  SETTINGS_PROJECTS,
  TASKS,
  TEAM,
  withinPath,
} from '../ui/src/workspace-nav.ts';

const pairs = (items: { href: string; label: string }[]) => items.map((item) => [item.href, item.label]);

describe('workspace navigation (#365, #369, redesign spec 2.2–2.3, decision 0014)', () => {
  it('lists work destinations on desktop, then Activity and Settings below the rule', () => {
    assert.deepEqual(pairs(DESKTOP_NAV), [
      ['/', 'Home'],
      ['/inbox', 'Inbox'],
      ['/tasks', 'Tasks'],
      ['/team', 'Team'],
      ['/projects', 'Projects'],
      ['/documents', 'Documents'],
    ]);
    assert.deepEqual(pairs(DESKTOP_NAV_SECONDARY), [
      ['/activity', 'Activity'],
      ['/settings', 'Settings'],
    ]);
    const labels = [...DESKTOP_NAV, ...DESKTOP_NAV_SECONDARY].map((item) => item.label);
    assert.ok(!labels.includes('More'));
    // Team, Routines, Projects and Personal left the navigation in 0014; their pages still open by address.
    for (const gone of ['Routines', 'Personal']) assert.ok(!labels.includes(gone), gone);
  });

  it('gives the phone tab bar Home, Tasks, Team and More, with other destinations under More', () => {
    assert.deepEqual(pairs(MOBILE_TABS), [
      ['/', 'Home'],
      ['/tasks', 'Tasks'],
      ['/team', 'Team'],
      ['/more', 'More'],
    ]);
    assert.deepEqual(pairs(MORE_ROWS), [
      ['/inbox', 'Inbox'],
      ['/projects', 'Projects'],
      ['/documents', 'Documents'],
      ['/activity', 'Activity'],
      ['/settings', 'Settings'],
    ]);
    for (const row of MORE_ROWS) assert.ok(row.description, `${row.label} has a one-line description`);
    const phone = [...MOBILE_TABS, ...MORE_ROWS].map((item) => item.label);
    for (const gone of ['Routines', 'Personal']) assert.ok(!phone.includes(gone), gone);
  });

  it('lists the Settings subpages under /settings with their page titles, Agents and Projects first (0014)', () => {
    assert.deepEqual(pairs(SETTINGS_PAGES), [
      ['/settings/agents', 'Agents'],
      ['/settings/stuck', 'Stuck tasks'],
      ['/projects', 'Projects'],
      ['/settings/platforms', 'Platforms'],
      ['/settings/github', 'GitHub'],
      ['/settings/webhooks', 'Webhooks'],
      ['/settings/data', 'Export and backups'],
      ['/settings/passkeys', 'Passkeys'],
    ]);
    for (const page of SETTINGS_PAGES) assert.ok(page.description, `${page.label} has a one-line description`);
    // The Settings entry for Projects opens the Projects page itself, with a description of what is managed there.
    assert.equal(SETTINGS_PROJECTS.href, PROJECTS.href);
    assert.equal(SETTINGS_AGENTS.label, 'Agents');
  });

  it('marks one tab active for every page, with More for the pages that have no tab', () => {
    const activeTabs = (path: string) => MOBILE_TABS.filter((tab) => isNavActive(path, tab)).map((tab) => tab.label);
    assert.deepEqual(activeTabs('/'), ['Home']);
    assert.deepEqual(activeTabs('/inbox'), ['More']);
    assert.deepEqual(activeTabs('/team'), ['Team']);
    assert.deepEqual(activeTabs('/agents/ada'), ['Team']);
    assert.deepEqual(activeTabs('/tasks/new'), ['Tasks']);
    assert.deepEqual(activeTabs('/tasks'), ['Tasks']);
    assert.deepEqual(activeTabs('/tasks/t1'), ['Tasks']);
    assert.deepEqual(activeTabs('/history/task/t1'), ['Tasks']);
    // Pages that left the navigation still open by address, under More on a phone.
    for (const path of [
      '/more', '/projects', '/projects/p1', '/history/project/p1', '/roles/writer', '/history/role/r1',
      '/personal', '/documents', '/documents/d1', '/rules', '/rules/x1', '/history/document/d1',
      '/history/rules', '/activity', '/settings', '/settings/agents', '/settings/stuck', '/settings/passkeys',
    ]) {
      assert.deepEqual(activeTabs(path), ['More'], path);
    }
  });

  it('marks one sidebar item active, and none on /more', () => {
    const all = [...DESKTOP_NAV, ...DESKTOP_NAV_SECONDARY];
    const active = (path: string) => all.filter((item) => isNavActive(path, item)).map((item) => item.label);
    assert.deepEqual(active('/tasks/t1'), ['Tasks']);
    assert.deepEqual(active('/documents/d1'), ['Documents']);
    assert.deepEqual(active('/rules'), ['Documents']);
    assert.deepEqual(active('/activity'), ['Activity']);
    assert.deepEqual(active('/settings/agents'), ['Settings']);
    assert.deepEqual(active('/settings/stuck'), ['Settings']);
    // Agents and Projects are managed from Settings; work types (role pages) are texts under Documents.
    assert.deepEqual(active('/team'), ['Team']);
    assert.deepEqual(active('/agents/ada'), ['Team']);
    assert.deepEqual(active('/projects'), ['Projects']);
    assert.deepEqual(active('/history/project/p1'), ['Projects']);
    assert.deepEqual(active('/roles/writer'), ['Documents']);
    assert.deepEqual(active('/history/role/r1'), ['Documents']);
    // Personal is not linked: its page opens by address with no sidebar item active.
    assert.deepEqual(active('/personal'), []);
    assert.deepEqual(active('/history/document/d1'), ['Documents']);
    assert.deepEqual(active('/history/rules'), ['Documents']);
    assert.deepEqual(active('/history/rules/x1'), ['Documents']);
    assert.deepEqual(active('/history/task/t1'), ['Tasks']);
    assert.deepEqual(active('/more'), []);
    assert.equal(isNavActive('/documents', PROJECTS), false);
    assert.equal(isNavActive('/personal', PERSONAL), true);
    assert.equal(withinPath('/map', '/more'), false);
    assert.equal(withinPath('/settings-old', '/settings'), false);
  });

  it('keeps the global create action scoped to the selected project on the Tasks list', () => {
    assert.equal(newTaskHref('/tasks', '?project=atlas'), '/tasks/new?project=atlas');
    assert.equal(newTaskHref('/tasks', '?project=-'), '/tasks/new');
    assert.equal(newTaskHref('/tasks', '?project=a%20b'), '/tasks/new?project=a%20b');
    assert.equal(newTaskHref('/team', '?project=atlas'), '/tasks/new');
  });

  it('draws outline glyphs with the even-odd rule and keeps the filled ones as they were', () => {
    assert.equal(HOME.icon, WORKSPACE_NAV_ICONS.overview);
    assert.equal(TEAM.icon, WORKSPACE_NAV_ICONS.roles);
    // Every Settings subpage has an outline glyph, except Projects, which keeps the Projects page's own glyph.
    const settingsOwn = SETTINGS_PAGES.filter((page) => page !== SETTINGS_PROJECTS);
    for (const item of [INBOX, DOCUMENTS, ACTIVITY, SETTINGS, ...settingsOwn]) assert.ok(OUTLINED_NAV_ICONS.has(item.icon), item.label);
    assert.equal(SETTINGS_PROJECTS.icon, PROJECTS.icon);
    for (const item of [HOME, PROJECTS, TASKS, TEAM, MORE]) assert.ok(!OUTLINED_NAV_ICONS.has(item.icon), item.label);
  });
});

describe('redirects of old paths (redesign spec 2.1)', () => {
  it('opens Activity for /log and keeps the query of an item history (#449)', () => {
    assert.equal(redirectFor('/log', '', ''), '/activity');
    assert.equal(redirectFor('/log', '?entity_type=task&entity_id=t1', ''), '/activity?entity_type=task&entity_id=t1');
  });

  it('opens Inbox for Approvals links: changes at #changes, threads by their permalink (#370)', () => {
    assert.equal(redirectFor('/changes', '', ''), '/inbox#changes');
    assert.equal(redirectFor('/changes', '?tab=changes', '#change-12'), '/inbox#changes');
    assert.equal(redirectFor('/changes', '?tab=feed', ''), '/inbox#changes');
    assert.equal(redirectFor('/reviews', '', ''), '/inbox');
    assert.equal(redirectFor('/reviews', '?status=open&tab=reviews', '#rc_1'), '/inbox#rc_1');
    assert.equal(redirectFor('/reviews', '?status=resolved', '#rc_1'), '/inbox/resolved#rc_1');
  });

  it('opens the one Inbox page for the old Inbox tabs and status chips (#370)', () => {
    assert.equal(redirectFor('/inbox', '?tab=changes', ''), '/inbox#changes');
    assert.equal(redirectFor('/inbox', '?tab=feed', '#change-3'), '/inbox#changes');
    assert.equal(redirectFor('/inbox', '?status=open', '#rc_1'), '/inbox#rc_1');
    assert.equal(redirectFor('/inbox', '?status=all', ''), '/inbox');
    assert.equal(redirectFor('/inbox', '?status=resolved', ''), '/inbox/resolved');
    assert.equal(redirectFor('/inbox', '', '#change-3'), '/inbox#changes');
    assert.equal(redirectFor('/inbox', '', '#rc_1'), null);
    assert.equal(redirectFor('/inbox', '', '#changes'), null);
    assert.equal(redirectFor('/inbox/resolved', '', ''), null);
  });

  it('opens the one Tasks list for the old views and the Inbox for "Mine" (#368)', () => {
    assert.equal(redirectFor('/tasks', '?mine=1', ''), '/inbox');
    assert.equal(redirectFor('/tasks', '?scope=mine&project=atlas', ''), '/inbox');
    // Kanban and Dependencies showed every status: the list keeps that and the other filters.
    assert.equal(redirectFor('/tasks', '?view=kanban', ''), '/tasks?status=all');
    assert.equal(redirectFor('/tasks', '?view=board&role=writer', ''), '/tasks?role=writer&status=all');
    assert.equal(redirectFor('/tasks', '?view=dependencies&focus=t1&agent=ada', ''), '/tasks?agent=ada&status=all');
    assert.equal(redirectFor('/tasks', '?view=kanban&status=blocked', ''), '/tasks?status=blocked');
    assert.equal(redirectFor('/tasks', '?view=list&project=atlas', ''), '/tasks?project=atlas');
    assert.equal(redirectFor('/tasks', '?mine=&scope=all', ''), '/tasks');
    // "Open and in progress" and "open" are the default "Open" now.
    assert.equal(redirectFor('/tasks', '?status=active&role=writer', ''), '/tasks?role=writer');
    assert.equal(redirectFor('/tasks', '?status=open', ''), '/tasks');
    for (const search of ['', '?status=blocked', '?status=all&archived=1', '?project=-&from=agents']) {
      assert.equal(redirectFor('/tasks', search, ''), null, search);
    }
    // A task's old tabs: Checklist opens its section, Details the page.
    assert.equal(redirectFor('/tasks/t1', '?tab=checklist', ''), '/tasks/t1#checklist');
    assert.equal(redirectFor('/tasks/t1', '?tab=details', '#conversation'), '/tasks/t1#conversation');
    assert.equal(redirectFor('/tasks/t1', '?edit=1', ''), null);
    assert.equal(redirectFor('/tasks/new', '?project=atlas&parent=t1', ''), null);
  });

  it('opens Team for the agent list and the Team map, and Team at #roles for the role list', () => {
    assert.equal(redirectFor('/agents', '', ''), '/team');
    assert.equal(redirectFor('/map', '', ''), '/team');
    assert.equal(redirectFor('/agents', '?tab=roles', ''), '/team#roles');
    assert.equal(redirectFor('/team', '?tab=roles', ''), '/team#roles');
    assert.equal(redirectFor('/team', '?tab=agents', ''), null);
    assert.equal(redirectFor('/roles', '', ''), '/team#roles');
    assert.equal(redirectFor('/agents/ada', '', ''), null);
    assert.equal(redirectFor('/roles/writer', '', ''), null);
    assert.equal(redirectFor('/roles/new', '', ''), null);
  });

  it('moves the settings pages under /settings and keeps the setup welcome', () => {
    assert.equal(redirectFor('/connections', '?welcome=1', ''), '/settings/platforms?welcome=1');
    assert.equal(redirectFor('/github', '', ''), '/settings/github');
    assert.equal(redirectFor('/webhooks', '', ''), '/settings/webhooks');
    assert.equal(redirectFor('/data', '', ''), '/settings/data');
    assert.equal(redirectFor('/passkeys', '', ''), '/settings/passkeys');
    // Agent access held the orchestrator and the role checks; the orchestrator is ticked on Agents now (0014).
    assert.equal(redirectFor('/settings/access', '', ''), '/settings/agents');
  });

  it('opens an old Documents hub filter as the Type filter, dropping values it no longer has (#443)', () => {
    assert.equal(redirectFor('/documents', '?filter=documents', ''), '/documents?type=documents');
    assert.equal(redirectFor('/documents', '?filter=rules&archived=1', ''), '/documents?archived=1&type=rules');
    assert.equal(redirectFor('/documents', '?filter=instructions', '#x'), '/documents?type=instructions#x');
    assert.equal(redirectFor('/documents', '?filter=all', ''), '/documents');
    assert.equal(redirectFor('/documents', '?filter=strategy&project=atlas', ''), '/documents?project=atlas');
    // A Type already in the address wins.
    assert.equal(redirectFor('/documents', '?type=rules&filter=documents', ''), '/documents?type=rules');
    assert.equal(redirectFor('/documents', '?type=documents', ''), null);
    assert.equal(redirectFor('/documents/doc_1', '?filter=documents', ''), null);
  });

  it('leaves current paths alone', () => {
    for (const path of ['/', '/activity', '/documents', '/rules', '/rules/x1', '/roles/r1', '/documents/d1', '/more', '/tasks', '/inbox', '/team', '/settings', '/settings/agents', '/settings/stuck', '/projects', '/personal']) {
      assert.equal(redirectFor(path, '?x=1', '#y'), null, path);
    }
  });

  it('opens Home for a routine\'s old pages: routines are not shown in the dashboard (0014)', () => {
    for (const path of ['/routines', '/routines/rtn_1', '/routines/rtn_1/edit', '/history/routine', '/history/routine/rtn_1']) {
      assert.equal(redirectFor(path, '?errors=1', '#x'), '/', path);
    }
    // Only a routine's own paths: a look-alike path is left alone.
    assert.equal(redirectFor('/routines-old', '', ''), null);
    assert.equal(redirectFor('/history/routines', '', ''), null);
    for (const item of [...DESKTOP_NAV, ...DESKTOP_NAV_SECONDARY, ...MOBILE_TABS, ...MORE_ROWS, ...SETTINGS_PAGES]) {
      assert.ok(!item.href.startsWith('/routines') && !(item.also ?? []).some((href) => href.includes('routine')), item.label);
    }
  });

  it('opens each Reading page on the text\'s own page, keeping the version and fragment (#443)', () => {
    assert.equal(redirectFor('/read', '', ''), '/documents');
    assert.equal(redirectFor('/read', '?archived=1', ''), '/documents?archived=1');
    assert.equal(redirectFor('/read/rules', '', ''), '/rules');
    assert.equal(redirectFor('/read/rules/rul_x', '?v=3', ''), '/rules/rul_x?v=3');
    assert.equal(redirectFor('/read/role/writer', '', '#c1'), '/roles/writer#c1');
    assert.equal(redirectFor('/read/project/p1', '?v=2', ''), '/projects/p1?v=2');
    assert.equal(redirectFor('/read/document/doc_1', '', ''), '/documents/doc_1');
    assert.equal(redirectFor('/read/unknown/x', '', ''), null);
  });
});

describe('back link labels', () => {
  it('labels a fallback list path with its page title', () => {
    assert.equal(backLabelFor('/tasks?status=open'), 'Tasks');
    assert.equal(backLabelFor('/team#roles'), 'Team');
    assert.equal(backLabelFor('/settings'), 'Settings');
    assert.equal(backLabelFor('/activity'), 'Activity');
    assert.equal(backLabelFor('/personal'), 'Personal');
    assert.equal(backLabelFor('/'), 'Home');
  });

  it('names the destination a page belongs to when it is not a list, so no back link is bare', () => {
    assert.equal(backLabelFor('/projects/p1'), 'Projects');
    assert.equal(backLabelFor('/projects/p1/documents'), 'Projects');
    assert.equal(backLabelFor('/roles/writer'), 'Documents');
    assert.equal(backLabelFor('/agents/ada?from=map'), 'Team');
    assert.equal(backLabelFor('/documents/d1'), 'Documents');
    assert.equal(backLabelFor('/rules/x1'), 'Documents');
    assert.equal(backLabelFor('/tasks/t1'), 'Tasks');
    assert.equal(backLabelFor('/history/role/r1'), 'Documents');
    assert.equal(backLabelFor('/history/task/t1'), 'Tasks');
    assert.equal(backLabelFor('/settings/webhooks'), 'Webhooks');
    assert.equal(backLabelFor('/settings/agents'), 'Agents');
    assert.equal(backLabelFor('/settings/stuck'), 'Stuck tasks');
  });

  it('gives every interface route a non-empty label', () => {
    for (const path of [
      '/', '/inbox', '/search', '/tasks', '/tasks/t1', '/projects', '/projects/p1', '/projects/p1/documents', '/documents',
      '/documents/d1', '/team', '/roles/r1', '/agents/a1', '/agents/a1/tasks', '/agents/a1/activity', '/rules', '/rules/x1',
      '/history/rules',
      '/history/project/p1', '/history/role/r1', '/history/document/d1', '/activity', '/settings', '/settings/platforms', '/settings/agents', '/settings/stuck',
      '/settings/github', '/settings/webhooks', '/settings/data', '/settings/passkeys', '/more',
    ]) {
      const label = backLabelFor(path);
      assert.ok(label && label !== 'Back', path);
    }
  });
});
