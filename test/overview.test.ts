import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tx } from '../src/db/db.ts';
import { recordEvent } from '../src/domain/core.ts';
import { workspaceSummary } from '../src/mcp/summary.ts';
import { registerOwner, startService } from './helpers/harness.ts';

test('owner overview counts current work and attention from the existing domain records', async (t) => {
  const env = await startService({ adminChannel: false });
  t.after(() => env.close());
  const endpoint = '/api/owner/overview';
  assert.equal((await fetch(env.base + endpoint)).status, 401);

  const { browser } = await registerOwner(env);
  const create = (kind: string, json: unknown) => browser.json('/api/owner/' + kind, { json });
  const empty = await browser.json(endpoint);
  assert.deepEqual(empty.totals, { projects: 0, roles: 0, agents: 0, open_tasks: 0, routines: 0 });
  assert.deepEqual(empty.attention, { reviews: 0, changes: 0 });

  const role = await create('roles', { name: 'Development', slug: 'development', instruction: 'Ship.' });
  const project = await create('projects', { name: 'Atlas', slug: 'atlas' });
  await create('tasks', { title: 'Open', project: project.id });
  await create('tasks', { title: 'In progress', project: project.id, status: 'in_progress' });
  await create('tasks', { title: 'Blocked', project: project.id, status: 'blocked', blocking_reason: 'Waiting on design.' });
  await create('tasks', { title: 'Review', project: project.id, status: 'in_review' });
  await create('tasks', { title: 'Done', project: project.id, status: 'done', result: 'Done.' });
  await create('tasks', { title: 'Cancelled', project: project.id, status: 'cancelled' });
  const archived = await create('tasks', { title: 'Archived', project: project.id });
  await create('archive', { type: 'task', id: archived.id });
  const lastRun = '2026-11-28T12:30:00.000Z';
  const routine = await create('routines', { name: 'Daily build', role: role.id, status: 'enabled', schedule: 'Daily', timezone: 'UTC', last_run_at: lastRun });
  // The later local clock is earlier in UTC; recent runs are ordered by the actual instant.
  const pausedRun = '2026-11-28T14:00:00.000+02:00';
  const paused = await create('routines', { name: 'Paused', role: role.id, status: 'paused', schedule: 'Daily', timezone: 'UTC', last_run_at: pausedRun });
  const retired = await create('routines', { name: 'Retired', role: role.id, schedule: 'Daily', timezone: 'UTC' });
  await create('archive', { type: 'routine', id: retired.id });
  assert.ok(paused.id);

  await create('reviews', { target_type: 'role', target_id: role.id, field: 'instruction', body: 'Please review.' });
  const { member_id: memberId } = await browser.json('/api/owner/me');
  tx(env.svc.db, () => recordEvent(env.svc.db, { kind: 'system', memberId }, 'system', null, 'test.completed', 'Sample system change'));
  const view = await browser.json(endpoint);
  // Open tasks are not done and not cancelled, the set of the Tasks list's default "Open" filter (#448).
  assert.deepEqual(view.totals, { projects: 1, roles: 1, agents: 0, open_tasks: 4, routines: 2 });
  assert.equal(view.totals.open_tasks, view.statuses.open + view.statuses.in_progress + view.statuses.blocked + view.statuses.in_review);
  assert.deepEqual(view.statuses, { open: 1, in_progress: 1, blocked: 1, in_review: 1, done: 1, cancelled: 1 });
  assert.deepEqual(view.projects, [{ id: project.id, name: 'Atlas', open: 4, done: 1 }]);
  assert.deepEqual(view.routines, {
    enabled: 1,
    paused: 1,
    errors: 0,
    // Failing routines outside personal projects, for the Home tile (#442).
    work_errors: 0,
    upcoming: 0,
    overdue: 0,
    overdue_runs: [],
    recent_runs: [
      { id: routine.id, name: 'Daily build', last_run_at: lastRun, last_run_status: 'ok' },
      { id: paused.id, name: 'Paused', last_run_at: pausedRun, last_run_status: 'ok' },
    ],
    upcoming_runs: [],
    failing_runs: [],
  });
  const counts = await browser.json('/api/owner/reviews/counts');
  const changes = await browser.json('/api/owner/changes');
  assert.equal(view.attention.reviews, counts.open + counts.answered);
  assert.equal(view.attention.changes, changes.items.length);
  assert.deepEqual(view.attention, { reviews: 1, changes: 1 });
});

test('owner overview lists failing routines, newest failure first, and MCP summary lists the same (#448)', async (t) => {
  const env = await startService({ adminChannel: false });
  t.after(() => env.close());
  const { browser } = await registerOwner(env);
  const create = (kind: string, json: unknown) => browser.json('/api/owner/' + kind, { json });
  const role = await create('roles', { name: 'Operations', slug: 'operations', instruction: 'Run checks.' });
  const routine = (name: string, extra: Record<string, unknown>) =>
    create('routines', { name, role: role.id, schedule: 'Daily', timezone: 'UTC', status: 'enabled', ...extra });
  const older = await routine('Nightly export', { last_run_at: '2026-11-28T01:00:00.000Z', last_run_status: 'failed', last_run_result: 'Disk full' });
  const newer = await routine('Hourly sync', { status: 'paused', last_run_at: '2026-11-29T01:00:00.000Z', last_run_status: 'failed', last_run_result: 'Timeout' });
  await routine('Healthy check', { last_run_at: '2026-11-30T01:00:00.000Z', last_run_status: 'ok' });
  const archived = await routine('Old failure', { last_run_at: '2026-11-30T02:00:00.000Z', last_run_status: 'failed', last_run_result: 'Gone' });
  await create('archive', { type: 'routine', id: archived.id });

  const view = await browser.json('/api/owner/overview');
  assert.equal(view.routines.errors, 2);
  assert.deepEqual(view.routines.failing_runs, [
    { id: newer.id, name: 'Hourly sync', last_run_at: '2026-11-29T01:00:00.000Z' },
    { id: older.id, name: 'Nightly export', last_run_at: '2026-11-28T01:00:00.000Z' },
  ]);
  const { member_id: memberId } = await browser.json('/api/owner/me');
  const summary = workspaceSummary(env.svc.db, memberId, false) as { routines: Record<string, unknown> };
  assert.deepEqual(JSON.parse(JSON.stringify(summary.routines.failing_runs)), view.routines.failing_runs);
});

test('owner overview lists enabled routines whose next run is past, oldest first (#556)', async (t) => {
  const env = await startService({ adminChannel: false });
  t.after(() => env.close());
  const { browser } = await registerOwner(env);
  const create = (kind: string, json: unknown) => browser.json('/api/owner/' + kind, { json });
  const role = await create('roles', { name: 'Operations', slug: 'operations', instruction: 'Run checks.' });
  const routine = (name: string, extra: Record<string, unknown>) =>
    create('routines', { name, role: role.id, schedule: 'Daily', timezone: 'UTC', status: 'enabled', ...extra });
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const stale = await routine('Weekly digest', { next_run_at: ago(5 * 86_400_000) });
  const recent = await routine('Hourly sync', { next_run_at: ago(3 * 3_600_000) });
  await routine('Just now', { next_run_at: ago(60_000) }); // inside the grace period
  await routine('Future', { next_run_at: new Date(Date.now() + 86_400_000).toISOString() });
  await routine('Event only', {}); // no next run: never overdue
  await routine('Paused', { status: 'paused', next_run_at: ago(86_400_000) });
  const retired = await routine('Retired', { next_run_at: ago(86_400_000) });
  await create('archive', { type: 'routine', id: retired.id });

  const view = await browser.json('/api/owner/overview');
  assert.equal(view.routines.overdue, 2);
  assert.deepEqual(view.routines.overdue_runs.map((r: { id: string }) => r.id), [stale.id, recent.id]);
  assert.equal(view.routines.upcoming, 1);
});
