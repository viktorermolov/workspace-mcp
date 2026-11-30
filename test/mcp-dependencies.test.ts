import assert from 'node:assert/strict';
import { test } from 'node:test';
import { get } from '../src/db/db.ts';
import { call, connectAgent, registerOwner, startService } from './helpers/harness.ts';

test('MCP reads reverse task edges and adds prerequisite IDs only to the opted-in search page', async (t) => {
  const env = await startService({ adminChannel: false });
  t.after(() => env.close());
  const { browser } = await registerOwner(env);
  const { client } = await connectAgent(env, browser, 'Dependency reader');
  t.after(() => client.close());
  const write = (route: string, json: unknown) => browser.json('/api/owner/' + route, { json });
  const task = (title: string, depends_on: string[] = []) => write('tasks', { title, depends_on });
  const a = await task('Graph prerequisite');
  const b = await task('Graph dependent Beta', [a.id]);
  const c = await task('Graph dependent Charlie', [a.id]);
  const retired = await task('Graph dependent archived', [a.id]);
  await write('archive', { type: 'task', id: retired.id });

  const eventCount = () => get<{ count: number }>(env.svc.db, 'SELECT count(*) AS count FROM event')!.count;
  const before = eventCount();
  const view = await call(client, 'get', { type: 'task', id: a.id });
  const byId = (left: { id: string }, right: { id: string }) => left.id.localeCompare(right.id);
  assert.deepEqual([...view.dependents].sort(byId), [b, c].map(({ id, title, status }) => ({ id, title, status })).sort(byId));
  assert.ok(!Object.hasOwn(view, 'more_dependents'));

  const input = { types: ['task'], query: 'Graph', limit: 1 };
  const legacy = await call(client, 'search', input);
  assert.ok(!Object.hasOwn(legacy.results[0], 'depends_on'));
  let cursor: string | undefined;
  const seen = new Set<string>();
  for (let i = 0; i < 3; i++) {
    const page = await call(client, 'search', { ...input, ...(cursor ? { cursor } : {}), include_dependencies: true });
    assert.equal(page.results.length, 1);
    const row = page.results[0];
    assert.ok(!seen.has(row.id));
    seen.add(row.id);
    assert.deepEqual(row.depends_on, row.id === a.id ? [] : [a.id]);
    if (i === 0) {
      const { depends_on, ...unchanged } = row;
      assert.ok(Array.isArray(depends_on));
      assert.deepEqual({ ...page, results: [unchanged] }, legacy);
    }
    cursor = page.next_cursor;
  }
  assert.deepEqual(seen, new Set([a.id, b.id, c.id]));
  assert.equal(cursor, null);
  assert.equal(eventCount(), before);

  await write('archive', { type: 'task', id: a.id });
  const archived = await call(client, 'get', { type: 'task', id: a.id });
  assert.deepEqual(new Set(archived.dependents.map((d: { id: string }) => d.id)), new Set([b.id, c.id, retired.id]));
  const activePage = await call(client, 'search', { types: ['task'], query: 'Graph', include_dependencies: true });
  assert.equal(activePage.results.length, 2);
  for (const row of activePage.results) assert.deepEqual(row.depends_on, [a.id]);

  const capped = await task('Fan-out prerequisite');
  for (let i = 0; i < 101; i++) await task(`Fan-out dependent ${i}`, [capped.id]);
  const capView = await call(client, 'get', { type: 'task', id: capped.id });
  assert.equal(capView.dependents.length, 100);
  assert.equal(capView.more_dependents, 1);
});
