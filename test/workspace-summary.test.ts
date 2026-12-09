import assert from 'node:assert/strict';
import { test } from 'node:test';
import { get } from '../src/db/db.ts';
import { LIMITS } from '../src/domain/core.ts';
import { call, connectAgent, registerOwner, startService } from './helpers/harness.ts';

test('MCP summary matches owner aggregates without owner markers, connection fields or writes', async (t) => {
  const env = await startService({ adminChannel: false });
  t.after(() => env.close());
  const { browser } = await registerOwner(env);
  const create = (kind: string, json: unknown) => browser.json('/api/owner/' + kind, { json });
  const dev = await create('roles', { name: 'Development', slug: 'dev', instruction: 'Ship.' });
  const project = await create('projects', { name: 'Atlas', slug: 'atlas' });
  const { client } = await connectAgent(env, browser, 'Active platform');
  t.after(() => client.close());
  const other = (await connectAgent(env, browser, 'Inactive platform')).client;
  t.after(() => other.close());
  const { connections } = await browser.json('/api/owner/connections');
  const active = connections.find((c: { name: string }) => c.name === 'Active platform').client_id;
  const inactive = connections.find((c: { name: string }) => c.name === 'Inactive platform').client_id;
  for (const platform of [active, inactive]) {
    await create(`connections/${encodeURIComponent(platform)}/roles`, { roles: [dev.id], confirm: true });
  }
  const ada = await create('agents', { name: 'Ada', platform: active, roles: [dev.id] });
  const bea = await create('agents', { name: 'Bea', platform: active, roles: [dev.id] });
  const hidden = await create('agents', { name: 'Hidden', platform: inactive, roles: [dev.id] });
  const task = (title: string, for_agent: string) => create('tasks', { title, role: dev.id, project: project.id, for_agent });
  for (let i = 0; i <= LIMITS.listMax; i++) await task(`Open ${i}`, ada.slug);
  const claimed = await task('Claimed from wildcard', '*');
  await call(client, 'claim_task', { id: claimed.id, claimed_role: dev.slug, agent: bea.slug });
  const archived = await task('Archived task', ada.slug);
  await create('archive', { type: 'task', id: archived.id });

  await create('routines', {
    name: 'Daily build', role: dev.id, schedule: 'Daily', timezone: 'UTC', last_run_at: '2026-11-28T12:30:00Z',
  });
  const retired = await create('routines', { name: 'Retired', role: dev.id, schedule: 'Daily', timezone: 'UTC' });
  await create('archive', { type: 'routine', id: retired.id });
  await create('reviews', { target_type: 'role', target_id: dev.id, field: 'instruction', body: 'Review the change.' });

  const ownerOverview = await browser.json('/api/owner/overview');
  const ownerWorkload = await browser.json('/api/owner/workload');
  const reviewCounts = await browser.json('/api/owner/reviews/counts');
  const events = () => get<{ n: number }>(env.svc.db, 'SELECT count(*) AS n FROM event')!.n;
  const before = events();
  const summary = await call(client, 'summary', {});
  const tool = (await client.listTools()).tools.find(t => t.name === 'summary');
  assert.equal(tool?.annotations?.readOnlyHint, true);
  assert.equal(events(), before);
  // `attention` and the Home tile's `routines.work_errors` (#442: failing routines outside personal projects) are
  // dashboard-only; MCP summary is not filtered by the Personal scope rule.
  const { attention, routines: { work_errors: workErrors, ...routines }, ...shared } = ownerOverview;
  assert.ok(attention.changes > 0, 'fixture must have owner-only unreviewed changes');
  assert.equal(workErrors, ownerOverview.routines.errors, 'no personal routines in this fixture');
  assert.deepEqual(summary, {
    ...shared,
    routines,
    reviews: { open: reviewCounts.open, answered: reviewCounts.answered },
    workload: {
      roles: { [dev.slug]: ownerWorkload.roles[dev.id] },
      agents: {
        [ada.slug]: ownerWorkload.agents[ada.id],
        [bea.slug]: ownerWorkload.agents[bea.id],
        [hidden.slug]: ownerWorkload.agents[hidden.id],
      },
    },
  });
  assert.equal(summary.statuses.open, LIMITS.listMax + 1);
  assert.equal(summary.routines.enabled, 1);
  assert.deepEqual(summary.workload.agents[bea.slug], {
    open: 0, in_progress: 1, capacity: 3, status: 'partially_busy', load_pct: 33,
  });

  await task('Assigned to inactive platform', hidden.slug);
  await create(`connections/${encodeURIComponent(inactive)}/revoke`, {});
  const beforeSecond = events();
  const after = await call(client, 'summary', {});
  const directory = await call(client, 'search', { types: ['agent'] });
  assert.equal(events(), beforeSecond);
  assert.equal(after.totals.agents, directory.total);
  assert.equal(after.totals.agents, 2);
  assert.ok(!Object.hasOwn(after.workload.agents, hidden.slug));
  assert.ok(!JSON.stringify(after).includes(inactive));
});
