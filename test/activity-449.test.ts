import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';

type Page = { events: { id: number; summary: string; entity_type: string; actor_kind: string; agent: string | null }[]; has_more: boolean };

describe('Activity filters: who, what and project (#449)', () => {
  let env: TestEnv;
  let owner: Browser;
  const summaries = async (query: string) => (await owner.json<Page>(`/api/owner/log/latest?${query}`)).events.map((e) => e.summary);

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Developer', slug: 'developer' } });
    const client = (await connectAgent(env, owner, 'Grok')).client;
    const list = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const grokId = list.connections.find((c) => c.name === 'Grok')!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(grokId)}/roles`, { json: { roles: ['developer'], confirm: true } });
    await owner.json('/api/owner/agents', { json: { name: 'Ada', platform: grokId, roles: ['developer'] } });
    await owner.json('/api/owner/agents', { json: { name: 'Bea', platform: grokId, roles: ['developer'] } });
    await owner.json('/api/owner/projects', { json: { name: 'Alpha', slug: 'alpha' } });
    await owner.json('/api/owner/projects', { json: { name: 'Beta', slug: 'beta' } });
    await owner.json('/api/owner/tasks', { json: { title: 'Owner task in Alpha', project: 'alpha', role: 'developer', for_agent: 'ada' } });
    await owner.json('/api/owner/documents', { json: { title: 'Alpha notes', body: 'x', kind: 'note', attach_to: { type: 'project', id: 'alpha' } } });
    await call(client, 'save_task', { title: 'Ada task in Beta', role: 'developer', for_agent: 'ada', project: 'beta', claimed_role: 'developer', agent: 'ada' });
    await call(client, 'save_task', { title: 'Bea task in Alpha', role: 'developer', for_agent: 'bea', project: 'alpha', claimed_role: 'developer', agent: 'bea' });
    await call(client, 'save_routine', { name: 'Beta routine', role: 'developer', schedule: '0 9 * * *', timezone: 'UTC', project: 'beta', for_agent: 'ada', agent: 'ada', claimed_role: 'developer' });
  });

  after(async () => {
    await env.close();
  });

  it('who: You, one agent, or System', async () => {
    const mine = (await owner.json<Page>('/api/owner/log/latest?who=me')).events;
    assert.ok(mine.length > 0);
    assert.ok(mine.every((e) => e.actor_kind === 'owner'));
    const ada = (await owner.json<Page>('/api/owner/log/latest?who=agent:ada')).events;
    assert.ok(ada.length > 0);
    assert.ok(ada.every((e) => e.actor_kind === 'agent' && e.agent === 'ada'));
    assert.ok(ada.some((e) => e.summary.includes('Ada task in Beta')));
    assert.ok(!ada.some((e) => e.summary.includes('Bea task')));
    const system = (await owner.json<Page>('/api/owner/log/latest?who=system')).events;
    assert.ok(system.every((e) => e.actor_kind === 'system'));
    assert.deepEqual(await summaries('who=agent:nobody'), []);
  });

  it('what: groups of entity types; Settings is everything else', async () => {
    const tasks = (await owner.json<Page>('/api/owner/log/latest?what=tasks')).events;
    assert.ok(tasks.length >= 3);
    assert.ok(tasks.every((e) => e.entity_type === 'task'));
    assert.ok((await owner.json<Page>('/api/owner/log/latest?what=routines')).events.every((e) => e.entity_type === 'routine'));
    const settings = (await owner.json<Page>('/api/owner/log/latest?what=settings')).events;
    assert.ok(settings.length > 0);
    assert.ok(!settings.some((e) => ['task', 'project', 'document', 'role', 'routine'].includes(e.entity_type)));
  });

  it('project: the project and its tasks, routines and documents', async () => {
    const alpha = await summaries('project=alpha');
    assert.ok(alpha.some((s) => s.includes('Owner task in Alpha')));
    assert.ok(alpha.some((s) => s.includes('Bea task in Alpha')));
    assert.ok(!alpha.some((s) => s.includes('Ada task in Beta') || s.includes('Beta routine')));
    assert.ok(alpha.some((s) => s.includes('Alpha notes')), 'project-scoped document events');
    const beta = await summaries('project=beta');
    assert.ok(beta.some((s) => s.includes('Ada task in Beta')));
    assert.ok(beta.some((s) => s.includes('Beta routine')));
    assert.ok(!beta.some((s) => s.includes('in Alpha')));
    assert.deepEqual(await summaries('project=missing'), []);
  });

  it('filters combine and reject unknown values', async () => {
    assert.deepEqual((await summaries('project=beta&who=agent:ada&what=routines')).length, 1);
    assert.deepEqual(await summaries('project=beta&who=agent:bea'), []);
    const bad = await owner.fetch('/api/owner/log/latest?what=nonsense');
    assert.equal(bad.status, 400);
    assert.equal((await owner.fetch('/api/owner/log/latest?who=ada')).status, 400);
  });

  it('the Routines list filters by agent', async () => {
    const ada = await owner.json<{ routines: { name: string; agent: string }[] }>('/api/owner/routines?agent=ada');
    assert.deepEqual(ada.routines.map((r) => r.name), ['Beta routine']);
    assert.deepEqual((await owner.json<{ routines: unknown[] }>('/api/owner/routines?agent=bea')).routines, []);
    assert.equal((await owner.json<{ routines: unknown[] }>('/api/owner/routines')).routines.length, 1);
  });
});
