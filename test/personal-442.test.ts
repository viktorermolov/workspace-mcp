import assert from 'node:assert/strict';
import { after, before, describe, it, test } from 'node:test';
import { all, get, openDatabase, run, runAppMigrations } from '../src/db/db.ts';
import { migrations } from '../src/db/schema.ts';
import { ensureOwnerMember } from '../src/domain/entities.ts';
import { dueGroupOf, dueGroups, newPersonalTaskHref, withoutOwnerRole } from '../ui/src/personal.ts';
import { call, connectAgent, registerOwner, startService, ToolError, type Browser, type TestEnv } from './helpers/harness.ts';

type Client = Awaited<ReturnType<typeof connectAgent>>['client'];
type Project = { id: string; slug: string; rev: number; kind: string; unchanged?: boolean };
type Task = { id: string; title: string; project: string | null; due_date: string | null };
type Personal = {
  projects: { id: string; slug: string; name: string; owner_role: { slug: string; name: string } | null; open: number }[];
  assistants: { slug: string; name: string; platform: { name: string; active: boolean } | null; roles: string[]; current_task_count: number }[];
  tasks: { total: number; items: (Task & { project_name: string | null })[]; dependencies: unknown[] };
  routines: { total: number; items: { id: string; name: string; project_name: string | null }[] };
  documents: { total: number; items: { id: string; title: string; project_name: string | null }[] };
  activity: { entity_type: string; entity_id: string; action: string; by: { kind: string } }[];
};

test('migration 37 marks every existing project as a work project and refuses other kinds', () => {
  const db = openDatabase(':memory:');
  try {
    const at = '2026-12-01T00:00:00.000Z';
    db.exec('CREATE TABLE app_migration (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
    for (const m of migrations.filter((x) => x.id <= 36)) {
      if (m.sql) db.exec(m.sql);
      if (m.run) m.run(db);
      run(db, 'INSERT INTO app_migration (id, name, applied_at) VALUES (?,?,?)', m.id, m.name, at);
    }
    const member = ensureOwnerMember(db).id;
    run(db, `INSERT INTO project (id, member_id, slug, name, focus, state, repos, rev, stage, created_at, updated_at)
             VALUES ('proj_old', ?, 'old', 'Old project', 'Focus', '', '[]', 4, 'idea', ?, ?)`, member, at, at);

    assert.equal(runAppMigrations(db), migrations.filter((m) => m.id > 36).length);
    assert.equal(get<{ name: string }>(db, 'SELECT name FROM app_migration WHERE id = 37')!.name, 'project-kind');
    const row = get<Record<string, unknown>>(db, 'SELECT * FROM project WHERE id = ?', 'proj_old')!;
    assert.deepEqual([row.kind, row.rev, row.stage, row.name], ['work', 4, 'idea', 'Old project']);
    run(db, "UPDATE project SET kind = 'personal' WHERE id = 'proj_old'");
    // The database refuses a kind outside the model even if a write skipped the domain checks.
    assert.throws(() => run(db, "UPDATE project SET kind = 'finance' WHERE id = 'proj_old'"), /CHECK constraint/);
    assert.throws(() => run(db, "UPDATE project SET kind = NULL WHERE id = 'proj_old'"), /NOT NULL/);
  } finally {
    db.close();
  }
});

describe('Personal projects and the dashboard scope rule (#442)', () => {
  let env: TestEnv;
  let owner: Browser;
  let grok: Client;
  let home: Client;
  const ada = { claimed_role: 'lead', agent: 'ada' };
  const hal = { claimed_role: 'assistant', agent: 'hal' };
  let work: Project;
  let personal: Project;
  const ids: Record<string, string> = {};

  const events = (id: string) => all<{ action: string; agent: string | null; data: string }>(
    env.svc.db, "SELECT action, agent, data FROM event WHERE entity_type = 'project' AND entity_id = ? ORDER BY id", id,
  );
  const indexed = (id: string) => get<{ body: string }>(env.svc.db, "SELECT body FROM search_fts WHERE entity_type = 'project' AND entity_id = ?", id)!.body;
  const rejects = async (fn: () => Promise<unknown>, pattern: RegExp) => {
    await assert.rejects(fn, (e: Error) => {
      assert.ok(e instanceof ToolError, `expected a tool error, got ${e}`);
      assert.match(e.message, pattern);
      return true;
    });
  };
  const taskList = (query = '') => owner.json<{ tasks: Task[] }>(`/api/owner/tasks${query}`);

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Lead', slug: 'lead' } });
    await owner.json('/api/owner/roles', { json: { name: 'Assistant', slug: 'assistant' } });
    grok = (await connectAgent(env, owner, 'Grok')).client;
    home = (await connectAgent(env, owner, 'Home server')).client;
    const conns = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const id = (n: string) => conns.connections.find((c) => c.name === n)!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(id('Grok'))}/roles`, { json: { roles: ['lead'], confirm: true } });
    await owner.json(`/api/owner/connections/${encodeURIComponent(id('Home server'))}/roles`, { json: { roles: ['assistant'], confirm: true } });
    await owner.json('/api/owner/agents', { json: { name: 'Ada', platform: id('Grok'), roles: ['lead'] } });
    await owner.json('/api/owner/agents', { json: { name: 'Hal', platform: id('Home server'), roles: ['assistant'] } });

    // Only the owner or the orchestrator changes projects (#565): Hal orchestrates while it sets Home life up, then Ada.
    await owner.json('/api/owner/agents/hal/orchestrator', { json: { orchestrator: true } });
    personal = await call<Project>(home, 'save_project', { name: 'Home life', slug: 'home-life', owner_role: 'assistant', kind: 'personal', ...hal });
    await owner.json('/api/owner/agents/ada/orchestrator', { json: { orchestrator: true } });
    work = await call<Project>(grok, 'save_project', { name: 'Atlas', ...ada });
    const task = (c: Client, who: Record<string, string>, json: Record<string, unknown>) => call<{ id: string }>(c, 'save_task', { ...json, ...who });
    ids.workTask = (await task(grok, ada, { title: 'Ship the atlas page', project: 'atlas', role: 'lead' })).id;
    ids.later = (await task(home, hal, { title: 'Renew the passport', project: 'home-life', role: 'assistant', due_date: '2099-01-10' })).id;
    ids.soon = (await task(home, hal, { title: 'Book the dentist', project: 'home-life', role: 'assistant', due_date: '2099-01-02' })).id;
    ids.undated = (await task(home, hal, { title: 'Sort the photos', project: 'home-life', role: 'assistant' })).id;
    ids.forOwner = (await task(home, hal, { title: 'Choose a gift', project: 'home-life', role: 'assistant', for_owner: true })).id;
    ids.noProject = (await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Loose end', role: 'lead' } })).id;
    const routine = (name: string, project: string, extra: Record<string, unknown> = {}) =>
      owner.json<{ id: string }>('/api/owner/routines', { json: { name, role: 'assistant', schedule: 'Daily', timezone: 'UTC', status: 'enabled', project, ...extra } });
    ids.personalRoutine = (await routine('Water the plants', personal.id, { last_run_at: '2026-12-01T08:00:00.000Z', last_run_status: 'failed', last_run_result: 'No reply' })).id;
    ids.workRoutine = (await routine('Nightly build', work.id, { last_run_at: '2026-12-01T09:00:00.000Z', last_run_status: 'failed', last_run_result: 'Red' })).id;
    ids.personalDoc = (await owner.json<{ id: string }>('/api/owner/documents', { json: { title: 'Packing list', body: 'Socks.', attach_to: { type: 'project', id: personal.id } } })).id;
  });
  after(() => env.close());

  it('sets kind over MCP, defaults to work and logs, versions and indexes the change in the same write', async () => {
    assert.equal(work.kind, 'work');
    assert.equal(personal.kind, 'personal');
    const created = JSON.parse(events(personal.id)[0]!.data) as Record<string, unknown>;
    assert.equal(created.kind, 'personal');
    assert.ok(!('kind' in (JSON.parse(events(work.id)[0]!.data) as object)), 'a work project records no kind on creation');
    assert.match(indexed(personal.id), /Personal/);

    const p = await call<Project>(grok, 'save_project', { name: 'Side', ...ada });
    const same = await call<Project>(grok, 'save_project', { id: p.id, rev: p.rev, kind: 'work', ...ada });
    assert.equal(same.unchanged, true, 'the same kind is not a change');
    const moved = await call<Project>(grok, 'save_project', { id: p.id, rev: p.rev, kind: 'personal', ...ada });
    assert.equal(moved.kind, 'personal');
    assert.equal(moved.rev, p.rev + 1);
    const last = events(p.id).at(-1)!;
    assert.equal(last.action, 'project.updated');
    assert.equal(last.agent, 'ada');
    const data = JSON.parse(last.data) as { changed: string[]; before: Record<string, unknown>; after: Record<string, unknown> };
    assert.deepEqual(data.changed, ['kind']);
    assert.deepEqual([data.before.kind, data.after.kind], ['work', 'personal']);
    assert.match(indexed(p.id), /Personal/);
    const back = await call<Project>(grok, 'save_project', { id: p.id, rev: moved.rev, kind: 'work', ...ada });
    assert.doesNotMatch(indexed(p.id), /Personal/);
    assert.equal(back.kind, 'work');
  });

  it('refuses an unknown kind over MCP and over the owner API, and changes nothing', async () => {
    const before = events(work.id).length;
    await rejects(() => call(grok, 'save_project', { id: work.id, rev: work.rev, kind: 'finance', ...ada }), /kind/);
    for (const json of [{ id: work.id, rev: work.rev, kind: 'finance' }, { id: work.id, rev: work.rev, kind: 1 }, { name: 'Never', kind: 'Personal' }]) {
      const r = await owner.fetch('/api/owner/projects', { json });
      assert.equal(r.status, 400, JSON.stringify(json));
    }
    assert.equal(events(work.id).length, before, 'no log entry for a refused save');
    assert.equal(all(env.svc.db, "SELECT id FROM project WHERE name = 'Never'").length, 0);
  });

  it('lets the owner create a personal project with its owner role (Set up Personal)', async () => {
    const p = await owner.json<Project & { owner_role: string | null }>('/api/owner/projects', { json: { name: 'Personal', kind: 'personal', owner_role: 'assistant' } });
    assert.equal(p.kind, 'personal');
    assert.equal(p.owner_role, 'assistant');
    const view = await owner.json<Personal>('/api/owner/personal');
    assert.deepEqual(view.projects.map((x) => x.name), ['Home life', 'Personal']);
    await owner.json('/api/owner/archive', { json: { type: 'project', id: p.id } });
    const afterArchive = await owner.json<Personal>('/api/owner/personal');
    assert.deepEqual(afterArchive.projects.map((x) => x.name), ['Home life'], 'an archived personal project is not shown');
  });

  it('leaves personal projects and their tasks out of Projects, Tasks and the Home counts', async () => {
    const projects = await owner.json<{ projects: { slug: string }[] }>('/api/owner/projects');
    assert.ok(projects.projects.some((p) => p.slug === 'atlas'));
    assert.ok(!projects.projects.some((p) => p.slug === 'home-life'), 'no personal project on Projects');

    const listed = (await taskList()).tasks.map((t) => t.id);
    assert.ok(listed.includes(ids.workTask!) && listed.includes(ids.noProject!));
    for (const k of ['later', 'soon', 'undated', 'forOwner']) assert.ok(!listed.includes(ids[k]!), `${k} is not on Tasks`);
    // The project page of a personal project links to its tasks: an explicit filter still lists them.
    const own = (await taskList('?project=home-life')).tasks.map((t) => t.id);
    assert.deepEqual(new Set(own), new Set([ids.later, ids.soon, ids.undated, ids.forOwner]));
    assert.ok(!(await taskList('?mine=1')).tasks.some((t) => t.id === ids.forOwner), 'For you on Tasks follows the rule too');

    const overview = await owner.json<{
      totals: { projects: number; open_tasks: number };
      statuses: { open: number };
      projects: { id: string }[];
      routines: { errors: number; work_errors: number };
    }>('/api/owner/overview');
    assert.equal(overview.totals.open_tasks, 2, 'the work task and the task with no project');
    assert.equal(overview.statuses.open, 2);
    assert.ok(!overview.projects.some((p) => p.id === personal.id));
    assert.equal(overview.totals.projects, (await owner.json<{ projects: unknown[] }>('/api/owner/projects')).projects.length);
    // The Routines page lists work routines only (#514), so its counts and Home's routine rows leave personal ones out.
    assert.equal(overview.routines.errors, 1);
    assert.equal(overview.routines.work_errors, 1);
  });

  it('keeps every MCP read unfiltered by kind', async () => {
    const summary = await call<{ totals: { projects: number; open_tasks: number } }>(home, 'summary', hal);
    assert.equal(summary.totals.open_tasks, 6, 'four personal tasks, the work task and the task with no project');
    assert.ok(summary.totals.projects >= 2);
    const got = await call<Project>(grok, 'get', { type: 'project', id: personal.id, ...ada });
    assert.equal(got.kind, 'personal');
    const found = await call<{ results: { type: string; id: string }[] }>(grok, 'search', { query: 'passport', ...ada });
    assert.ok(found.results.some((r) => r.id === ids.later), 'a lead finds a personal task by search');
    const task = await call<{ id: string }>(grok, 'get', { type: 'task', id: ids.soon, ...ada });
    assert.equal(task.id, ids.soon);
  });

  it('tags personal rows in Inbox and Search, and keeps personal routines out of Routines (#514)', async () => {
    const inbox = await owner.json<{ needs_you: { tasks_for_you: { items: { id: string; personal: boolean; project_name: string | null }[] } } }>('/api/owner/inbox');
    const row = inbox.needs_you.tasks_for_you.items.find((t) => t.id === ids.forOwner);
    assert.ok(row, 'a personal task for the owner is in the Inbox');
    assert.deepEqual([row.personal, row.project_name], [true, 'Home life']);

    // Routines lists work routines only (#514); a personal routine is on Personal and still opens by its address.
    const routines = await owner.json<{ routines: { id: string; personal: boolean }[] }>('/api/owner/routines');
    assert.ok(!routines.routines.some((r) => r.id === ids.personalRoutine), 'a personal routine is not in the Routines list');
    assert.equal(routines.routines.find((r) => r.id === ids.workRoutine)?.personal, false);
    const archived = await owner.json<{ routines: { id: string }[] }>('/api/owner/routines?archived=1');
    assert.ok(!archived.routines.some((r) => r.id === ids.personalRoutine));
    assert.equal((await owner.json<{ id: string }>(`/api/owner/routines/${ids.personalRoutine}`)).id, ids.personalRoutine);

    type Hits = { groups: { type: string; results: { id: string; personal: boolean }[] }[] };
    const hits = async (q: string) => (await owner.json<Hits>(`/api/owner/workspace-search?q=${q}`)).groups.flatMap((g) => g.results);
    assert.equal((await hits('passport')).find((h) => h.id === ids.later)?.personal, true);
    assert.equal((await hits('packing')).find((h) => h.id === ids.personalDoc)?.personal, true);
    // Routines are not shown in the dashboard (0014): the owner's Search has no Routines group.
    assert.equal((await hits('plants')).find((h) => h.id === ids.personalRoutine), undefined);
    assert.equal((await hits('home')).find((h) => h.id === personal.id)?.personal, true);
    const atlas = await hits('atlas');
    assert.ok(atlas.length > 0 && atlas.every((h) => h.personal === false), 'work results carry no tag');
  });

  it('serves the Personal page in one request', async () => {
    const view = await owner.json<Personal>('/api/owner/personal');
    assert.deepEqual(view.projects.map((p) => [p.slug, p.owner_role?.slug, p.open]), [['home-life', 'assistant', 4]]);
    assert.deepEqual(view.assistants.map((a) => [a.slug, a.name, a.platform?.name, a.roles]), [['hal', 'Hal', 'Home server', ['assistant']]]);
    assert.equal(view.tasks.total, 4);
    assert.deepEqual(view.tasks.items.map((t) => t.title), ['Book the dentist', 'Renew the passport', 'Sort the photos', 'Choose a gift'], 'by due date, no due date last');
    assert.ok(view.tasks.items.every((t) => t.project_name === 'Home life'));
    assert.deepEqual(view.routines.items.map((r) => r.name), ['Water the plants']);
    assert.equal(view.routines.total, 1);
    assert.deepEqual(view.documents.items.map((d) => d.title), ['Packing list']);
    assert.ok(view.activity.length > 0 && view.activity.length <= 10);
    assert.ok(view.activity.every((e) => !['task.read', 'document.synced'].includes(e.action)), 'no owner-only marks');
    const entities = new Set(view.activity.map((e) => e.entity_id));
    assert.ok(!entities.has(work.id) && !entities.has(ids.workTask!), 'no work activity');

    // A finished task leaves the list.
    const done = await call<{ rev: number }>(home, 'get', { type: 'task', id: ids.undated, ...hal });
    await call(home, 'save_task', { id: ids.undated, rev: done.rev, status: 'done', result: 'Sorted.', ...hal });
    const afterDone = await owner.json<Personal>('/api/owner/personal');
    assert.equal(afterDone.tasks.total, 3);
    assert.equal(afterDone.projects[0]!.open, 3);
  });

  it('returns an empty Personal page when nothing is set up', async () => {
    const env2 = await startService();
    try {
      const b = (await registerOwner(env2)).browser;
      await b.json('/api/owner/projects', { json: { name: 'Work only' } });
      const view = await b.json<Personal>('/api/owner/personal');
      assert.deepEqual(view.projects, []);
      assert.deepEqual(view.assistants, []);
      assert.deepEqual([view.tasks.total, view.routines.total, view.documents.total, view.activity.length], [0, 0, 0, 0]);
    } finally {
      env2.close();
    }
  });
});

describe('Personal page rules (#442, spec 3.12)', () => {
  const now = new Date(2026, 11, 9, 12, 0, 0);
  const t = (id: string, due: string | null) => ({ id, due_date: due });

  it('groups tasks as Overdue, Due today, Later and No due date on the local calendar, keeping the order', () => {
    const groups = dueGroups([t('a', '2026-12-01'), t('b', '2026-12-09'), t('c', '2026-12-08'), t('d', '2027-01-01'), t('e', null), t('f', '2026-12-10')], now);
    assert.deepEqual(groups.map((g) => [g.title, g.tasks.map((x) => x.id)]), [
      ['Overdue', ['a', 'c']],
      ['Due today', ['b']],
      ['Later', ['d', 'f']],
      ['No due date', ['e']],
    ]);
    assert.deepEqual(dueGroups([t('x', null)], now).map((g) => g.key), ['none'], 'only groups with tasks');
    assert.equal(dueGroupOf(null, '2026-12-09'), 'none');
  });

  it('prefills New personal task with the project, and the assistant only when there is exactly one', () => {
    const project = { id: 'p1', slug: 'home-life', name: 'Home life', owner_role: { slug: 'assistant', name: 'Assistant' }, open: 0 };
    const hal = { slug: 'hal', name: 'Hal', platform: null, roles: ['assistant'], current_tasks: [], current_task_count: 0, last_activity_at: null };
    assert.equal(newPersonalTaskHref({ projects: [], assistants: [] }), null);
    assert.equal(newPersonalTaskHref({ projects: [project], assistants: [hal] }), '/tasks/new?project=home-life&role=assistant&agent=hal');
    assert.equal(newPersonalTaskHref({ projects: [project], assistants: [hal, { ...hal, slug: 'eve' }] }), '/tasks/new?project=home-life');
    assert.equal(newPersonalTaskHref({ projects: [project], assistants: [] }), '/tasks/new?project=home-life');
    assert.deepEqual(withoutOwnerRole({ projects: [project, { ...project, id: 'p2', owner_role: null }] }).map((p) => p.id), ['p2']);
  });
});
