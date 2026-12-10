import assert from 'node:assert/strict';
import { test } from 'node:test';
import { get, run } from '../src/db/db.ts';
import { ROUTINE_PAGE_SIZE } from '../src/domain/routines.ts';
import { registerOwner, startService } from './helpers/harness.ts';

/** #514 leftovers: personal work stays off role pages and Team (#524); grouped routine pages keep a group in one run (#526). */

test('a role page and Team leave personal routines and personal tasks out (#524)', async () => {
  const env = await startService({ adminChannel: false });
  try {
    const owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Assistant', slug: 'assistant' } });
    await owner.json('/api/owner/projects', { json: { name: 'Atlas launch', slug: 'atlas' } });
    await owner.json('/api/owner/projects', { json: { name: 'Home life', slug: 'home-life', kind: 'personal' } });
    const routine = (name: string, project: string) =>
      owner.json('/api/owner/routines', { json: { name, role: 'assistant', schedule: 'Daily', timezone: 'UTC', status: 'enabled', project } });
    await routine('Nightly build', 'atlas');
    await routine('Daily Brief', 'home-life');
    const task = (title: string, project: string) => owner.json('/api/owner/tasks', { json: { title, role: 'assistant', project, for_agent: '*' } });
    await task('Fix the build', 'atlas');
    await task('Renew passport', 'home-life');

    const map = await owner.json<{ roles: { slug: string; open_total: number; open_task_list: { title: string }[]; routines: { name: string }[] }[] }>('/api/owner/map');
    const assistant = map.roles.find((r) => r.slug === 'assistant')!;
    assert.deepEqual(assistant.routines.map((r) => r.name), ['Nightly build']);
    assert.deepEqual(assistant.open_task_list.map((t) => t.title), ['Fix the build']);
    assert.equal(assistant.open_total, 1);
    const team = await owner.json<{ roles: { slug: string; open: number }[] }>('/api/owner/team');
    assert.equal(team.roles.find((r) => r.slug === 'assistant')!.open, 1);
  } finally {
    await env.close();
  }
});

test('grouped routine pages order by project or agent first, the group with none last (#526)', async () => {
  const env = await startService({ adminChannel: false });
  try {
    const owner = (await registerOwner(env)).browser;
    const lead = await owner.json<{ id: string }>('/api/owner/roles', { json: { name: 'Lead', slug: 'lead' } });
    const alpha = await owner.json<{ id: string }>('/api/owner/projects', { json: { name: 'Alpha', slug: 'alpha' } });
    const beta = await owner.json<{ id: string }>('/api/owner/projects', { json: { name: 'Beta', slug: 'beta' } });
    const member = get<{ id: string }>(env.svc.db, 'SELECT id FROM member')!;
    const at = '2026-11-29T12:00:00.000Z';
    const insert = (id: string, name: string, project: string | null) =>
      run(env.svc.db, `INSERT INTO routine (id, member_id, role_id, project_id, name, schedule, timezone, status, rev, created_at, updated_at)
        VALUES(?, ?, ?, ?, ?, 'synthetic', 'UTC', 'enabled', 1, ?, ?)`, id, member.id, lead.id, project, name, at, at);
    // Names sort the other way round (Z first), so only the group order can keep a project together.
    for (let i = 0; i < 105; i++) insert(`rtn_a_${i}`, `Z alpha ${String(i).padStart(3, '0')}`, alpha.id);
    for (let i = 0; i < 105; i++) insert(`rtn_b_${i}`, `A beta ${String(i).padStart(3, '0')}`, beta.id);
    for (let i = 0; i < 3; i++) insert(`rtn_n_${i}`, `A loose ${i}`, null);

    type Page = { routines: { id: string; project: string | null }[]; next_offset: number | null };
    const first = await owner.json<Page>('/api/owner/routines?group=project');
    assert.equal(first.routines.length, ROUTINE_PAGE_SIZE);
    const second = await owner.json<Page>(`/api/owner/routines?group=project&offset=${first.next_offset}`);
    const runsOf = (page: Page) => page.routines.map((r) => r.project).filter((p, i, all) => p !== all[i - 1]);
    // Alpha, then Beta (cut by the page edge); the second page continues Beta, then no project.
    assert.deepEqual(runsOf(first), ['alpha', 'beta']);
    assert.deepEqual(runsOf(second), ['beta', null]);
    assert.equal(first.routines.filter((r) => r.project === 'beta').length + second.routines.filter((r) => r.project === 'beta').length, 105);
    assert.equal(second.next_offset, null);
  } finally {
    await env.close();
  }
});
