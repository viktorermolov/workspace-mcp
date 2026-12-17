import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { run } from '../src/db/db.ts';
import { connectAgent, registerOwner, startService, type Browser, type TestEnv } from './helpers/harness.ts';

interface Team {
  platforms: { id: string; name: string; active: boolean; last_activity_at: string | null }[];
  agents: {
    id: string;
    slug: string;
    name: string;
    archived: boolean;
    platform: { id: string; name: string; active: boolean } | null;
    workload: { open: number; in_progress: number; capacity: number } | null;
  }[];
  roles: {
    id: string;
    slug: string;
    archived: boolean;
    parent_id: string | null;
    orchestrator: boolean;
    agents: { slug: string; name: string; platform: string | null }[];
    open: number;
    documents: number;
  }[];
}

describe('Team page data in one request (#478)', () => {
  let env: TestEnv;
  let owner: Browser;
  const platformId: Record<string, string> = {};
  const roleId: Record<string, string> = {};

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    for (const [name, slug, parent] of [['Lead', 'lead', undefined], ['Writer', 'writer', 'lead'], ['Old', 'old', undefined]] as const) {
      roleId[slug] = (await owner.json<{ id: string }>('/api/owner/roles', { json: { name, slug, ...(parent ? { parent } : {}) } })).id;
    }
    for (const name of ['Grok', 'Claude', 'Hermes']) {
      await (await connectAgent(env, owner, name)).client.close();
    }
    const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    for (const c of connections) platformId[c.name] = c.client_id;
    for (const name of ['Grok', 'Claude']) {
      await owner.json(`/api/owner/connections/${encodeURIComponent(platformId[name]!)}/roles`, { json: { roles: ['lead', 'writer'], confirm: true } });
    }
    await owner.json(`/api/owner/roles/${roleId.lead}/edit-any`, { json: { edit_any: true } });
    await owner.json('/api/owner/agents', { json: { name: 'Ada', platform: platformId.Grok, roles: ['lead'] } });
    await owner.json('/api/owner/agents', { json: { name: 'Bea', platform: platformId.Grok, roles: ['writer'] } });
    const cy = await owner.json<{ id: string }>('/api/owner/agents', { json: { name: 'Cy', platform: platformId.Claude, roles: ['writer'] } });
    const dee = await owner.json<{ id: string }>('/api/owner/agents', { json: { name: 'Dee', platform: platformId.Grok, roles: [] } });
    await owner.json(`/api/owner/agents/${cy.id}/archive`, { json: {} });
    // An agent imported without a platform.
    run(env.svc.db, 'UPDATE agent SET client_id = NULL WHERE id = ?', dee.id);
    await owner.json('/api/owner/tasks', { json: { title: 'Draft', role: 'writer' } });
    await owner.json('/api/owner/tasks', { json: { title: 'Plan', role: 'lead', for_agent: 'ada' } });
    const done = await owner.json<{ id: string; rev: number }>('/api/owner/tasks', { json: { title: 'Shipped', role: 'writer' } });
    await owner.json('/api/owner/tasks', { json: { id: done.id, rev: done.rev, status: 'done', result: 'Done.' } });
    await owner.json('/api/owner/documents', { json: { title: 'Style guide', body: 'Short.', attach_to: { type: 'role', id: roleId.writer } } });
    await owner.json('/api/owner/archive', { json: { type: 'role', id: roleId.old } });
    await owner.json(`/api/owner/connections/${encodeURIComponent(platformId.Hermes!)}/revoke`, { json: {} });
  });

  after(async () => {
    await env.close();
  });

  it('lists connected platforms by name and leaves out a revoked platform with no active agent', async () => {
    const team = await owner.json<Team>('/api/owner/team');
    assert.deepEqual(team.platforms.map((p) => [p.name, p.active]), [['Claude', true], ['Grok', true]]);
  });

  it('keeps a revoked platform while an active agent runs on it', async () => {
    await owner.json(`/api/owner/connections/${encodeURIComponent(platformId.Claude!)}/revoke`, { json: {} });
    let team = await owner.json<Team>('/api/owner/team');
    // Cy is archived, so Claude has no active agent and drops out once revoked.
    assert.deepEqual(team.platforms.map((p) => [p.name, p.active]), [['Grok', true]]);
    run(env.svc.db, 'UPDATE agent SET archived_at = NULL WHERE slug = ?', 'cy');
    team = await owner.json<Team>('/api/owner/team');
    assert.deepEqual(team.platforms.map((p) => [p.name, p.active]), [['Grok', true], ['Claude', false]]);
    run(env.svc.db, "UPDATE agent SET archived_at = '2026-01-01T00:00:00.000Z' WHERE slug = ?", 'cy');
  });

  it('returns every agent, archived and unattached included, with its workload', async () => {
    const team = await owner.json<Team>('/api/owner/team');
    const by = Object.fromEntries(team.agents.map((a) => [a.slug, a]));
    assert.deepEqual(Object.keys(by).sort(), ['ada', 'bea', 'cy', 'dee']);
    assert.equal(by.cy!.archived, true);
    assert.equal(by.dee!.platform, null);
    assert.equal(by.ada!.platform?.id, platformId.Grok);
    assert.equal(by.ada!.workload?.open, 1);
    assert.equal(by.ada!.workload?.in_progress, 0);
    assert.equal(by.ada!.workload?.capacity, 3);
  });

  it('returns roles with reporting line, orchestrator flag, active agents, open tasks and documents', async () => {
    const team = await owner.json<Team>('/api/owner/team');
    const by = Object.fromEntries(team.roles.map((r) => [r.slug, r]));
    assert.deepEqual(team.roles.map((r) => r.slug), ['lead', 'old', 'writer']);
    assert.equal(by.writer!.parent_id, roleId.lead);
    assert.equal(by.lead!.parent_id, null);
    assert.equal(by.lead!.orchestrator, true);
    assert.equal(by.writer!.orchestrator, false);
    assert.equal(by.old!.archived, true);
    // Archived Cy no longer counts as taking the role.
    assert.deepEqual(by.writer!.agents, [{ slug: 'bea', name: 'Bea', platform: 'Grok' }]);
    assert.deepEqual(by.lead!.agents, [{ slug: 'ada', name: 'Ada', platform: 'Grok' }]);
    // Open means not done and not cancelled.
    assert.equal(by.writer!.open, 1);
    assert.equal(by.lead!.open, 1);
    assert.equal(by.writer!.documents, 1);
    assert.equal(by.lead!.documents, 0);
  });
});
