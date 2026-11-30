import assert from 'node:assert/strict';
import { test } from 'node:test';
import { run, tx } from '../src/db/db.ts';
import { recordEvent } from '../src/domain/core.ts';
import { registerOwner, startService } from './helpers/harness.ts';

test('owner preview counts and list pages use the same scope and retain all matching rows', async (t) => {
  const env = await startService({ adminChannel: false });
  t.after(() => env.close());
  const { browser } = await registerOwner(env);
  const { member_id: member } = await browser.json<{ member_id: string }>('/api/owner/me');
  const project = await browser.json<{ id: string }>('/api/owner/projects', { json: { name: 'Scoped previews' } });
  const time = '2026-01-01T00:00:00Z';
  const agent = 'agt_fixture_preview';
  const db = env.svc.db;
  tx(db, () => {
    run(db, 'INSERT INTO agent(id, member_id, slug, name, created_at, updated_at) VALUES(?,?,?,?,?,?)', agent, member, 'preview', 'Preview Agent', time, time);
    for (let i = 0; i < 52; i++) {
      const suffix = i.toString().padStart(2, '0');
      run(db, "INSERT INTO task(id,member_id,title,project_id,agent_id,claimed_agent,status,created_by_kind,created_at,updated_at) VALUES(?,?,?,?,?,?,'open','owner',?,?)",
        'task_preview_' + suffix, member, 'Assigned ' + suffix, project.id, agent, 'preview', time, time);
      run(db, "INSERT INTO document(id,member_id,title,kind,scope_type,scope_id,created_at,updated_at) VALUES(?,?,?,'note','project',?,?,?)",
        'doc_preview_' + suffix, member, 'Document ' + suffix, project.id, time, time);
      recordEvent(db, { kind: 'agent', memberId: member, agent: 'preview' }, 'project', project.id, 'fixture.event', 'Activity ' + suffix);
    }
    run(db, "INSERT INTO task(id,member_id,title,claimed_agent,status,created_by_kind,created_at,updated_at) VALUES(?,?,?,'preview','in_progress','owner',?,?)",
      'task_taken', member, 'Taken', time, time);
    run(db, "INSERT INTO task(id,member_id,title,agent_id,project_id,status,created_by_kind,created_at,updated_at,archived_at) VALUES(?,?,?,?,?,'open','owner',?,?,?)",
      'task_hidden', member, 'Hidden', agent, project.id, time, time, time);
    run(db, "INSERT INTO document(id,member_id,title,kind,scope_type,scope_id,created_at,updated_at,archived_at) VALUES(?,?,?,'note','project',?,?,?,?)",
      'doc_hidden', member, 'Hidden', project.id, time, time, time);
  });

  const agentUrl = '/api/owner/agents/preview';
  const projectUrl = '/api/owner/projects/' + project.id + '/documents';
  assert.equal((await fetch(env.base + projectUrl)).status, 401);
  const invalid = await browser.fetch(projectUrl + '?offset=-1');
  assert.equal(invalid.status, 400);

  const detail = await browser.json<{
    tasks_for_agent: unknown[]; tasks_for_agent_total: number; tasks_claimed_total: number; recent_total: number;
  }>(agentUrl);
  assert.equal(detail.tasks_for_agent.length, 50);
  assert.equal(detail.tasks_for_agent_total, 52);
  assert.equal(detail.tasks_claimed_total, 1);
  assert.equal(detail.recent_total, 52);
  const card = await browser.json<{ open_tasks_total: number; documents_total: number }>('/api/owner/entity/project/' + project.id);
  assert.equal(card.open_tasks_total, 52);
  assert.equal(card.documents_total, 52);

  for (const [path, count] of [[projectUrl, 52], [agentUrl + '/tasks', 52], [agentUrl + '/activity', 52], [agentUrl + '/tasks?kind=taken', 1]] as const) {
    type Wire = { items: { id: string | number }[]; previous_offset: number | null; next_offset: number | null };
    const first = await browser.json<Wire>(path);
    assert.equal(first.items.length, Math.min(count, 50));
    assert.equal(first.previous_offset, null);
    if (count < 50) assert.equal(first.next_offset, null);
    else {
      assert.equal(first.next_offset, 50);
      const second = await browser.json<Wire>(path + (path.includes('?') ? '&' : '?') + 'offset=50');
      assert.equal(second.items.length, count - 50);
      assert.equal(second.previous_offset, 0);
      assert.equal(second.next_offset, null);
      assert.equal(new Set([...first.items, ...second.items].map((x) => x.id)).size, count);
    }
  }
});
