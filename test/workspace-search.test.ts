import assert from 'node:assert/strict';
import { test } from 'node:test';
import { run } from '../src/db/db.ts';
import { call, connectAgent, registerOwner, startService } from './helpers/harness.ts';
import { SEARCH_CATEGORIES } from '../ui/src/search.ts';

test('workspace-wide search is owner-only and searches five record kinds without archived results; routines stay in MCP search only (0014)', async (t) => {
  const env = await startService({ adminChannel: false });
  t.after(() => env.close());
  const endpoint = '/api/owner/workspace-search';
  assert.equal((await fetch(env.base + endpoint + '?q=atlas&archived=1')).status, 401);

  const owner = (await registerOwner(env)).browser;
  const create = (kind: string, json: Record<string, unknown>) => owner.json<{ id: string }>('/api/owner/' + kind, { json });
  const role = await create('roles', { name: 'Atlas Planner', slug: 'atlas-planner' });
  const project = await create('projects', { name: 'Atlas Migration' });
  const routine = await create('routines', { name: 'Atlas Check', role: role.id, schedule: 'Daily' });
  const removedRoutine = await create('routines', { name: 'Atlas Old Schedule', role: role.id, schedule: 'Weekends' });
  await create('archive', { type: 'routine', id: removedRoutine.id });
  const task = await create('tasks', { title: 'Publish Atlas' });
  const document = await create('documents', { title: 'Launch guide', body: 'The [Atlas] rollout is due [Friday]. <b>Literal</b>.' });
  const archived = await create('tasks', { title: 'Archived Atlas task' });
  await create('archive', { type: 'task', id: archived.id });

  const { client } = await connectAgent(env, owner, 'Synthetic platform');
  const { connections } = await owner.json<{ connections: { client_id: string }[] }>('/api/owner/connections');
  const agent = await create('agents', { name: 'Átlas Runner', slug: 'atlas-runner', platform: connections[0]!.client_id });
  const retired = await create('agents', { name: 'Atlas Retired', platform: connections[0]!.client_id });
  run(env.svc.db, 'UPDATE agent SET archived_at = ? WHERE id = ?', '2026-11-29T00:00:00Z', retired.id);

  const response = await owner.fetch(endpoint + '?q=ATLA');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const { groups } = await response.json() as { groups: { type: string; results: { id: string; snippet?: string; title_parts: { text: string; match: boolean }[]; snippet_parts?: { text: string; match: boolean }[] }[] }[] };
  // Groups come in the order the Search page shows them (redesign spec 3.14): Tasks, Projects, Documents,
  // Roles, Agents. Routines are not shown in the dashboard (0014), so the owner's Search has no Routines group.
  assert.deepEqual(groups.map((group) => [group.type, group.results.map((hit) => hit.id)]), [
    ['task', [task.id]], ['project', [project.id]], ['document', [document.id]], ['role', [role.id]],
    ['agent', [agent.id]],
  ]);
  assert.deepEqual(groups.map((group) => group.type), SEARCH_CATEGORIES.map((category) => category.type), 'the page and the API agree on the order');
  for (const [type, id, active] of [
    ['agent', retired.id, agent.id], ['task', archived.id, task.id],
  ]) {
    const [group] = (await owner.json(endpoint + '?q=atlas&archived=1&type=' + type)).groups;
    assert.deepEqual(group.results.map(({ id, archived }: { id: string; archived: boolean }) => [id, archived]).sort(),
      [[id, true], [active, false]].sort());
  }
  const docHit = groups.find((group) => group.type === 'document')!.results[0]!;
  const marks = (part: { text: string; match: boolean }[] = []) => part.filter((p) => p.match).map((p) => p.text);
  assert.deepEqual(marks(docHit.snippet_parts), ['Atlas']);
  assert.deepEqual(marks(groups.find((g) => g.type === 'task')!.results[0]!.title_parts), ['Atlas']);
  assert.deepEqual(marks(groups.find((g) => g.type === 'agent')!.results[0]!.title_parts), ['Átlas']);
  assert.deepEqual(marks(groups.find((g) => g.type === 'role')!.results[0]!.snippet_parts), ['atlas']);
  assert.equal(docHit.snippet_parts?.map((p) => p.text).join(''), docHit.snippet);
  assert.equal(docHit.snippet, 'The [Atlas] rollout is due [Friday]. <b>Literal</b>.');
  assert.equal(groups.find((group) => group.type === 'role')!.results[0]!.snippet?.trim(), 'atlas-planner');
  const search = await call<any>(client, 'search', { query: 'atlas' });
  const mcpDoc = search.results.find((hit: { id: string }) => hit.id === document.id);
  assert.equal(mcpDoc?.snippet, 'The [[Atlas]] rollout is due [Friday]. <b>Literal</b>.', 'MCP keeps the original bracketed format');
  assert.ok(!('snippet_parts' in mcpDoc) && !('archived' in mcpDoc), 'MCP keeps the original result fields');
  assert.ok(!search.results.some((hit: { type: string }) => hit.type === 'agent'), 'do not add owner agent data to MCP search');
  // MCP search keeps finding routines for saved prompts; the archived one only when asked.
  assert.ok(search.results.some((hit: { type: string; id: string }) => hit.type === 'routine' && hit.id === routine.id), 'MCP search still finds a routine');
  assert.ok(!search.results.some((hit: { id: string }) => hit.id === removedRoutine.id));
  const withArchived = await call<any>(client, 'search', { query: 'atlas', types: ['routine'], include_archived: true });
  assert.deepEqual(withArchived.results.map((hit: { id: string }) => hit.id).sort(), [routine.id, removedRoutine.id].sort());

  const seeded = await create('documents', { title: 'Sentinel test', body: 'Original literal passage' });
  // Seed the index directly: normal document input sanitizes control characters.
  run(env.svc.db, "UPDATE search_fts SET body = ? WHERE entity_type = 'document' AND entity_id = ?",
    'Atlas \u0001literal\u0002 [original]', seeded.id);
  const [collision] = (await owner.json(endpoint + '?q=literal&type=document')).groups[0].results;
  assert.deepEqual(collision.snippet_parts, [{ text: collision.snippet, match: false }]);
  assert.equal(collision.snippet, 'Atlas \u0001literal\u0002 [original]');

  assert.deepEqual(await owner.json(endpoint), { groups: [] });
  assert.equal((await owner.fetch(endpoint + '?q=!!!')).status, 400);
  assert.equal((await owner.fetch(endpoint + '?q=' + 'q'.repeat(201))).status, 400);
  assert.equal((await owner.fetch(endpoint + '?q=atlas&type=unknown')).status, 400);
  // No Routines group in the dashboard: an older address that names it searches every category instead.
  const routineAddress = await owner.json(endpoint + '?q=atlas&type=routine');
  assert.deepEqual(routineAddress.groups.map((g: { type: string }) => g.type), (await owner.json(endpoint + '?q=atlas')).groups.map((g: { type: string }) => g.type));
  assert.ok(!routineAddress.groups.some((g: { type: string }) => g.type === 'routine'));
  assert.equal((await owner.fetch(endpoint + '?q=atlas&type=routine&cursor=12')).status, 400);
  assert.equal((await owner.fetch(endpoint + '?q=atlas&cursor=12')).status, 400);
  assert.equal((await owner.fetch(endpoint + '?q=atlas&type=agent&cursor=-2')).status, 400);
});

test('workspace search exposes canonical category cursors without dropping subsequent matches', async (t) => {
  const env = await startService({ adminChannel: false });
  t.after(() => env.close());
  const owner = (await registerOwner(env)).browser;
  for (let i = 0; i < 13; i++) {
    await owner.json('/api/owner/tasks', { json: { title: 'Atlas card ' + i } });
  }
  const last = await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Atlas archive page sample' } });
  await owner.json('/api/owner/archive', { json: { type: 'task', id: last.id } });
  const url = '/api/owner/workspace-search?q=atlas&type=task&archived=1';
  const first = (await owner.json(url)).groups[0];
  assert.equal(first.results.length, 12);
  assert.equal(first.total, 14);
  const second = (await owner.json(url + '&cursor=' + encodeURIComponent(first.next_cursor))).groups[0];
  assert.equal(second.results.length, 2);
  assert.equal(second.next_cursor, null);
  assert.equal(new Set([...first.results, ...second.results].map((hit: { id: string }) => hit.id)).size, 14);
});

test('"Show archived" finds archived projects, documents and roles, and tags archived and personal results (#290)', async (t) => {
  const env = await startService({ adminChannel: false });
  t.after(() => env.close());
  const owner = (await registerOwner(env)).browser;
  const create = (kind: string, json: Record<string, unknown>) => owner.json<{ id: string }>('/api/owner/' + kind, { json });
  const archive = (type: string, id: string) => owner.json('/api/owner/archive', { json: { type, id } });
  const role = await create('roles', { name: 'Orbit Keeper', slug: 'orbit-keeper' });
  const oldRole = await create('roles', { name: 'Orbit Retired Role', slug: 'orbit-retired' });
  const work = await create('projects', { name: 'Orbit Launch', slug: 'orbit-launch' });
  const oldProject = await create('projects', { name: 'Orbit Old Project', slug: 'orbit-old' });
  const home = await create('projects', { name: 'Orbit Home', slug: 'orbit-home', kind: 'personal' });
  const doc = await create('documents', { title: 'Orbit notes', body: 'Orbit plan.', attach_to: { type: 'project', id: work.id } });
  const oldDoc = await create('documents', { title: 'Orbit draft', body: 'Orbit first draft.', attach_to: { type: 'project', id: home.id } });
  const homeTask = await create('tasks', { title: 'Orbit errand', project: home.id });
  const oldHomeTask = await create('tasks', { title: 'Orbit old errand', project: home.id });
  for (const [type, id] of [['role', oldRole.id], ['project', oldProject.id], ['document', oldDoc.id], ['task', oldHomeTask.id]] as const) {
    await archive(type, id);
  }

  type Hit = { id: string; archived: boolean; personal: boolean };
  type Groups = { groups: { type: string; results: Hit[] }[] };
  const tags = async (archived: boolean) => {
    const { groups } = await owner.json<Groups>('/api/owner/workspace-search?q=orbit' + (archived ? '&archived=1' : ''));
    return Object.fromEntries(groups.map((group) => [group.type, Object.fromEntries(group.results.map((hit) => [hit.id, [hit.archived, hit.personal]]))]));
  };

  // Without "Show archived": only active results, none tagged Archived; the personal project and its task are
  // tagged Personal (spec 3 conventions: personal items appear in Search with the tag).
  const active = await tags(false);
  assert.deepEqual(active.role, { [role.id]: [false, false] });
  assert.deepEqual(active.project, { [work.id]: [false, false], [home.id]: [false, true] });
  assert.deepEqual(active.document, { [doc.id]: [false, false] });
  assert.deepEqual(active.task, { [homeTask.id]: [false, true] });

  // With it: the archived role, project, document and task are found and tagged; an archived item of a
  // personal project carries both tags.
  const all = await tags(true);
  assert.deepEqual(all.role, { [role.id]: [false, false], [oldRole.id]: [true, false] });
  assert.deepEqual(all.project, { [work.id]: [false, false], [home.id]: [false, true], [oldProject.id]: [true, false] });
  assert.deepEqual(all.document, { [doc.id]: [false, false], [oldDoc.id]: [true, true] });
  assert.deepEqual(all.task, { [homeTask.id]: [false, true], [oldHomeTask.id]: [true, true] });
});
