import assert from 'node:assert/strict';
import { test } from 'node:test';
import { get, run } from '../src/db/db.ts';
import { ROUTINE_PAGE_SIZE } from '../src/domain/routines.ts';
import { registerOwner, startService } from './helpers/harness.ts';

test('owner routine list and detail use the current saved state, filters, and owner session', async () => {
  const env = await startService({ adminChannel: false });
  try {
    const owner = (await registerOwner(env)).browser;
    const writer = await owner.json<{ id: string }>('/api/owner/roles', { json: { name: 'Writer', slug: 'writer' } });
    await owner.json('/api/owner/roles', { json: { name: 'Editor', slug: 'editor' } });
    const create = (name: string, role: string, status: string) => owner.json<{ id: string; rev: number }>('/api/owner/routines', {
      json: { name, role, status, schedule: 'Weekdays at 9 am', timezone: 'America/Los_Angeles' },
    });
    const active = await create('Active check', 'writer', 'enabled');
    const paused = await create('Paused check', 'editor', 'paused');
    const archived = await create('Archived check', 'writer', 'enabled');
    await owner.json('/api/owner/archive', { json: { type: 'routine', id: archived.id } });
    const lastRun = '2026-11-29T12:00:00.000Z';
    const lastResult = 'Synthetic result.';
    await owner.json('/api/owner/routines', { json: { id: active.id, rev: active.rev, last_run_at: lastRun, last_run_result: lastResult, external_id: 'ext-123' } });

    for (const url of ['/api/owner/routines', '/api/owner/routines?archived=1', `/api/owner/routines/${active.id}`]) {
      assert.equal((await fetch(env.base + url)).status, 401);
    }
    const list = (q = '') => owner.json<{ routines: Array<{ id: string; last_run_at: string; last_run_result: string; archived: boolean }>; next_offset: number | null }>(`/api/owner/routines${q}`);
    assert.deepEqual((await list()).routines.map((r) => r.id), [active.id, paused.id]);
    assert.deepEqual((await list('?status=paused')).routines.map((r) => r.id), [paused.id]);
    assert.deepEqual((await list('?archived=1&status=enabled&role=writer')).routines.map((r) => [r.id, r.archived]), [[archived.id, true]]);
    assert.deepEqual((await list('?archived=1&status=paused')).routines, []);
    assert.deepEqual((await list('?archived=1&role=editor')).routines, []);
    assert.ok((await list('?archived=0')).routines.every((r) => !r.archived));
    assert.deepEqual((await list('?role=writer')).routines.map((r) => r.id), [active.id]);
    assert.deepEqual((await list(`?role=${writer.id}`)).routines.map((r) => r.id), [active.id]);
    assert.deepEqual((await list('?role=writer&status=paused')).routines, []);
    assert.equal((await list()).routines[0]?.last_run_at, lastRun);
    assert.equal((await list()).routines[0]?.last_run_result, lastResult);
    const detail = await owner.json<{ last_run_result: string; timezone: string; rev: number; external_id: string | null }>(`/api/owner/routines/${active.id}`);
    assert.equal(detail.last_run_result, lastResult);
    assert.equal(detail.timezone, 'America/Los_Angeles');
    assert.equal(detail.external_id, 'ext-123');
    assert.equal(detail.rev, active.rev + 1);
    assert.equal((await owner.json<{ archived: boolean }>(`/api/owner/routines/${archived.id}`)).archived, true);
    assert.equal((await owner.fetch('/api/owner/routines/rtn_missing')).status, 404);
    for (const query of ['?status=unknown', '?offset=-1', '?offset=1.5']) {
      assert.equal((await owner.fetch(`/api/owner/routines${query}`)).status, 400);
    }

    const member = get<{ id: string }>(env.svc.db, 'SELECT id FROM member')!;
    for (let i = 0; i < ROUTINE_PAGE_SIZE; i++) {
      run(env.svc.db, `INSERT INTO routine (id, member_id, role_id, name, schedule, timezone, status, rev, created_at, updated_at)
        VALUES(?, ?, ?, ?, 'synthetic', 'UTC', 'enabled', 1, ?, ?)`, `rtn_page_${i}`, member.id, writer.id, `Page check ${i}`, lastRun, lastRun);
    }
    const first = await list('?role=writer');
    assert.equal(first.routines.length, ROUTINE_PAGE_SIZE);
    assert.equal(first.next_offset, ROUTINE_PAGE_SIZE);
    const rest = await list(`?role=writer&offset=${first.next_offset}`);
    assert.equal(rest.routines.length, 1);
    assert.equal(rest.next_offset, null);
    assert.ok(!first.routines.some((r) => r.id === rest.routines[0]?.id));
  } finally {
    await env.close();
  }
});
