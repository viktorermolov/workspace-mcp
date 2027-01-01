import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { all, get } from '../src/db/db.ts';
import { saveRole } from '../src/domain/entities.ts';
import { DomainError, type Actor } from '../src/domain/core.ts';
import { call, connectAgent, registerOwner, startService, ToolError, type Browser, type TestEnv } from './helpers/harness.ts';

const err = (e: unknown) => JSON.parse((e as ToolError).message) as { error: string; message: string };

interface Warning {
  code: string;
  message: string;
}

describe('role checks on writes', () => {
  let env: TestEnv;
  let owner: Browser;
  let agent: Awaited<ReturnType<typeof connectAgent>>['client'];
  let clientId: string;
  let leadId: string;
  let internId: string;
  let memberId: string;
  let otherClientId: string;

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    const lead = await owner.json<{ id: string; slug: string; rev: number }>('/api/owner/roles', { json: { name: 'Lead', slug: 'lead' } });
    const intern = await owner.json<{ id: string; slug: string }>('/api/owner/roles', { json: { name: 'Intern', slug: 'intern' } });
    leadId = lead.id;
    internId = intern.id;
    memberId = get<{ member_id: string }>(env.svc.db, 'SELECT member_id FROM role WHERE id = ?', leadId)!.member_id;
    const conn = await connectAgent(env, owner, 'Grok');
    agent = conn.client;
    const list = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const grok = list.connections.find((c) => c.name === 'Grok');
    assert.ok(grok, 'Grok connection is listed');
    clientId = grok.client_id;
  });

  after(async () => {
    await env.close();
  });

  it('applies migration connection_roles after routines and #49\'s titled-rules-sets', () => {
    const applied = all<{ id: number; name: string }>(env.svc.db, 'SELECT id, name FROM app_migration ORDER BY id');
    assert.deepEqual(
      applied.map((m) => [m.id, m.name]),
      [
        [1, 'initial'],
        [2, 'routines'],
        [3, 'titled-rules-sets'],
        [4, 'connection_roles'],
        [5, 'role_parent'],
        [6, 'review-comments'],
        [7, 'github-issue-roles'],
        [8, 'agents'],
        [9, 'agent-authorship'],
        [10, 'task-for-agent'],
        [11, 'role-routes-tasks'],
        [12, 'agents-skipped-by-slug'],
        [13, 'connection-sole-agent'],
        [14, 'repair-reauth-duplicate-connections'],
        [15, 'repair-empty-active-duplicates'],
        [16, 'pending-client-bind'],
        [17, 'agent-archived-at'],
        [18, 'audit-retention-cursor'],
        [19, 'agent-slug-history'],
        [20, 'task-notice-facts'],
        [21, 'connection-activity-facts'],
        [22, 'role-bindings'],
        [23, 'connection-role-observation-facts'],
        [24, 'closed-task-inbox-notices'],
        [25, 'task-github-issue-link'],
        [26, 'task-versions'],
        [27, 'task-short-number-reviewer-owner'],
        [28, 'routine-run-fields'],
        [29, 'agent-capacity'],
        [30, 'review-comment-agent'],
        [31, 'file-links'],
        [32, 'task-owner-read'],
        [33, 'task-owner-read-comment'],
        [34, 'webhook-agent-target'],
        [35, 'project-stage'],
        [36, 'document-sync'],
        [37, 'project-kind'],
        [38, 'platform-roles-derived'],
        [39, 'agent-slug-alias'],
        [40, 'task-blocked-at'],
        [41, 'routine-prompt-versions-rules-archive'],
        [42, 'mcp-events-subscriptions'],
        [43, 'project-version-updated'],
        [44, 'agent-work-type-model'],
        [45, 'task-attached-documents'],
        [46, 'task-assignment-and-closing'],
        [47, 'task-comment-kind'],
        [48, 'owner-web-push'],
      ],
    );
  });

  it('in warning mode, a write without a confirmed list succeeds without a role warning, and records connection, role and owner_role', async () => {
    const settings = await owner.json<{ role_enforcement: string }>('/api/owner/connections');
    assert.equal(settings.role_enforcement, 'warn');
    const task = await call<{ id: string; warnings?: Warning[] }>(agent, 'save_task', { title: 'Lead task', role: 'lead', claimed_role: 'lead' });
    // A role is a work type and grants nothing (decision 0014): no list is needed and nothing is reported.
    assert.equal(task.warnings, undefined);
    const ev = get<{ claimed_role: string; connection_id: string; connection_name: string; data: string }>(
      env.svc.db,
      "SELECT claimed_role, connection_id, connection_name, data FROM event WHERE action = 'task.created' AND summary LIKE '%Lead task%' ORDER BY id DESC LIMIT 1",
    )!;
    assert.equal(ev.claimed_role, 'lead');
    assert.equal(ev.connection_id, clientId);
    assert.equal(ev.connection_name, 'Grok');
    assert.equal(JSON.parse(ev.data).owner_role, 'lead');
  });

  it('prefills a draft list from this connection\'s history only, unconfirmed', async () => {
    const other = (await connectAgent(env, owner, 'Other platform')).client;
    await call(other, 'save_task', { title: 'Other intern task', role: 'intern', claimed_role: 'intern' });
    const list = await owner.json<{
      connections: {
        client_id: string;
        name: string;
        roles: { slug: string; source: string }[];
        roles_confirmed: boolean;
        roles_suggested_at: string | null;
      }[];
    }>('/api/owner/connections');
    const grok = list.connections.find((c) => c.client_id === clientId)!;
    const otherConn = list.connections.find((c) => c.name === 'Other platform')!;
    assert.equal(grok.roles_confirmed, false);
    assert.deepEqual(grok.roles.map((r) => r.slug).sort(), ['lead']);
    assert.ok(grok.roles.every((r) => r.source === 'suggested'));
    assert.ok(!grok.roles.some((r) => r.slug === 'intern'), 'prefill must not include roles only seen on another connection');
    assert.deepEqual(otherConn.roles.map((r) => r.slug).sort(), ['intern']);
    assert.equal(grok.roles_suggested_at, null, 'GET must not persist the suggestion');
    assert.equal(otherConn.roles_suggested_at, null, 'GET must not persist the suggestion');
    assert.equal(get(env.svc.db, 'SELECT 1 FROM connection_role WHERE client_id = ?', clientId), undefined);
    assert.equal(get(env.svc.db, 'SELECT 1 FROM connection_role WHERE client_id = ?', otherConn.client_id), undefined);
    otherClientId = otherConn.client_id;
  });


  it('logs saving an already-empty unconfirmed connection role list', async () => {
    const before = get<{ n: number }>(
      env.svc.db,
      "SELECT count(*) AS n FROM event WHERE action = 'connection.roles_updated' AND entity_id = ?",
      otherClientId,
    )!.n;
    await owner.json(`/api/owner/connections/${encodeURIComponent(otherClientId)}/roles`, { json: { roles: [], confirm: false } });
    const ev = get<{ actor_kind: string; data: string }>(
      env.svc.db,
      "SELECT actor_kind, data FROM event WHERE action = 'connection.roles_updated' AND entity_id = ? ORDER BY id DESC LIMIT 1",
      otherClientId,
    )!;
    assert.equal(ev.actor_kind, 'owner');
    const data = JSON.parse(ev.data) as { role_ids: string[]; confirmed: boolean };
    assert.equal(data.confirmed, false);
    assert.deepEqual(data.role_ids, []);
    assert.equal(
      get<{ n: number }>(env.svc.db, "SELECT count(*) AS n FROM event WHERE action = 'connection.roles_updated' AND entity_id = ?", otherClientId)!.n,
      before + 1,
    );
    const other = (
      await owner.json<{ connections: { client_id: string; roles_confirmed: boolean; roles_suggested_at: string | null }[] }>('/api/owner/connections')
    ).connections.find((c) => c.client_id === otherClientId)!;
    assert.equal(other.roles_confirmed, false);
    assert.ok(other.roles_suggested_at, 'saving an empty draft still locks it');
  });

  it('logs saving a connection role list without confirming it', async () => {
    await owner.json(`/api/owner/connections/${encodeURIComponent(clientId)}/roles`, { json: { roles: ['lead'], confirm: false } });
    const ev = get<{ actor_kind: string; data: string }>(
      env.svc.db,
      "SELECT actor_kind, data FROM event WHERE action = 'connection.roles_updated' AND entity_id = ? ORDER BY id DESC LIMIT 1",
      clientId,
    )!;
    assert.equal(ev.actor_kind, 'owner');
    const data = JSON.parse(ev.data) as { role_ids: string[]; confirmed: boolean };
    assert.equal(data.confirmed, false);
    assert.deepEqual(data.role_ids, [leadId]);
    const grok = (
      await owner.json<{ connections: { client_id: string; roles_confirmed: boolean; roles_suggested_at: string | null }[] }>('/api/owner/connections')
    ).connections.find((c) => c.client_id === clientId)!;
    assert.equal(grok.roles_confirmed, false);
    assert.ok(grok.roles_suggested_at, 'saving a draft locks it so a later prefill cannot add removed roles');
  });

  it('refuses to turn on enforcement while an active connection has no confirmed list, unless the owner overrides', async () => {
    const blocked = await owner.fetch('/api/owner/settings/role-enforcement', { json: { mode: 'enforce' } });
    assert.equal(blocked.status, 400);
    const body = (await blocked.json()) as { error: string; unconfirmed?: { name: string }[] };
    assert.equal(body.error, 'invalid');
    assert.ok(body.unconfirmed && body.unconfirmed.length >= 1);

    const ok = await owner.json<{ role_enforcement: string; override: boolean }>('/api/owner/settings/role-enforcement', {
      json: { mode: 'enforce', override: true },
    });
    assert.equal(ok.role_enforcement, 'enforce');
    assert.equal(ok.override, true);
    const ev = get<{ data: string; actor_kind: string }>(
      env.svc.db,
      "SELECT data, actor_kind FROM event WHERE action = 'settings.role_enforcement' ORDER BY id DESC LIMIT 1",
    )!;
    assert.equal(ev.actor_kind, 'owner');
    const data = JSON.parse(ev.data) as { mode: string; override: boolean };
    assert.equal(data.mode, 'enforce');
    assert.equal(data.override, true);
  });

  it('in enforce, a draft (unconfirmed) list refuses nothing: the write and start succeed and the write is recorded', async () => {
    const task = await call<{ id: string; warnings?: Warning[] }>(agent, 'save_task', { title: 'Draft list in enforce', role: 'lead', claimed_role: 'lead' });
    assert.equal(task.warnings, undefined);
    const ev = get<{ claimed_role: string; connection_id: string }>(
      env.svc.db,
      "SELECT claimed_role, connection_id FROM event WHERE action = 'task.created' AND summary LIKE '%Draft list in enforce%' ORDER BY id DESC LIMIT 1",
    );
    assert.ok(ev, 'the write is recorded');
    assert.equal(ev.claimed_role, 'lead');
    assert.equal(ev.connection_id, clientId);
    const started = await call<{ instructions: { role: string } }>(agent, 'start', { role: 'lead' });
    assert.equal(started.instructions.role, 'lead');
  });

  it('a confirmed list grants and refuses nothing: the listed role and a role off the list both write in enforce', async () => {
    await owner.json(`/api/owner/connections/${encodeURIComponent(clientId)}/roles`, { json: { roles: ['lead'], confirm: true } });
    const task = await call<{ id: string; warnings?: Warning[] }>(agent, 'save_task', { title: 'Allowed lead task', role: 'lead', claimed_role: 'lead' });
    assert.equal(task.warnings, undefined);
    const offList = await call<{ id: string; title: string; warnings?: Warning[] }>(agent, 'save_task', { title: 'Intern off list', role: 'intern', claimed_role: 'intern' });
    assert.equal(offList.title, 'Intern off list');
    assert.equal(offList.warnings, undefined);
    const ev = get<{ claimed_role: string; data: string }>(
      env.svc.db,
      "SELECT claimed_role, data FROM event WHERE action = 'task.created' AND summary LIKE '%Intern off list%' ORDER BY id DESC LIMIT 1",
    )!;
    assert.equal(ev.claimed_role, 'intern');
    assert.equal(JSON.parse(ev.data).owner_role, 'intern');
    const routine = await call<{ id: string; name: string }>(agent, 'save_routine', { name: 'Intern daily', role: 'intern', schedule: 'every day', claimed_role: 'intern' });
    assert.equal(routine.name, 'Intern daily');
  });

  it('two roles on one connection sign as themselves; a role grants nothing, so the creator edits its task under either role, and edit_any does not open another\'s task', async () => {
    await owner.json(`/api/owner/connections/${encodeURIComponent(clientId)}/roles`, { json: { roles: ['lead', 'intern'], confirm: true } });
    const leadTask = await call<{ id: string; rev: number }>(agent, 'save_task', { title: 'Owned by lead', role: 'lead', claimed_role: 'lead' });
    const internTask = await call<{ id: string; rev: number }>(agent, 'save_task', { title: 'Owned by intern', role: 'intern', claimed_role: 'intern' });
    const asLead = get<{ claimed_role: string }>(env.svc.db, "SELECT claimed_role FROM event WHERE summary LIKE '%Owned by lead%' AND action = 'task.created' ORDER BY id DESC LIMIT 1")!;
    const asIntern = get<{ claimed_role: string }>(env.svc.db, "SELECT claimed_role FROM event WHERE summary LIKE '%Owned by intern%' AND action = 'task.created' ORDER BY id DESC LIMIT 1")!;
    assert.equal(asLead.claimed_role, 'lead');
    assert.equal(asIntern.claimed_role, 'intern');

    // The connection created the lead task, so it may change it whatever work type it names (decision 0014).
    const byIntern = await call<{ result: string; rev: number }>(agent, 'save_task', { id: leadTask.id, rev: leadTask.rev, result: 'intern helped', claimed_role: 'intern' });
    assert.equal(byIntern.result, 'intern helped');
    const internEdit = get<{ claimed_role: string; data: string }>(
      env.svc.db,
      "SELECT claimed_role, data FROM event WHERE action = 'task.updated' AND summary LIKE '%Owned by lead%' ORDER BY id DESC LIMIT 1",
    )!;
    assert.equal(internEdit.claimed_role, 'intern');
    assert.equal(JSON.parse(internEdit.data).owner_role, 'lead');

    // Routines are open to any agent.
    const routine = await call<{ id: string; rev: number }>(agent, 'save_routine', { name: 'Lead morning', role: 'lead', schedule: 'weekdays 9am', claimed_role: 'lead' });
    const paused = await call<{ status: string }>(agent, 'save_routine', { id: routine.id, rev: routine.rev, status: 'paused', claimed_role: 'intern' });
    assert.equal(paused.status, 'paused');

    // MCP cannot grant edit_any: the tool has no such argument and refuses the call (#157), and the domain rejects it too.
    const roleBefore = await call<{ edit_any: boolean; rev: number }>(agent, 'get', { type: 'role', id: leadId });
    assert.equal(roleBefore.edit_any, false);
    await assert.rejects(
      () => call(agent, 'save_role', { id: leadId, rev: roleBefore.rev, area: 'still lead', claimed_role: 'lead', edit_any: true }),
      (e: unknown) => /save_role has no argument \W+edit_any\W+/.test((e as Error).message),
    );
    const roleAfterMcp = await call<{ edit_any: boolean; rev: number }>(agent, 'get', { type: 'role', id: leadId });
    assert.equal(roleAfterMcp.edit_any, false);
    assert.equal(roleAfterMcp.rev, roleBefore.rev);

    const agentActor: Actor = { kind: 'agent', memberId, connectionId: clientId, connectionName: 'Grok', role: 'lead' };
    assert.throws(
      () => saveRole(env.svc.db, agentActor, { id: leadId, rev: roleAfterMcp.rev, edit_any: true }),
      (e: unknown) => e instanceof DomainError && e.code === 'invalid' && /edit_any can only be set by the owner/.test(e.message),
    );

    await owner.json(`/api/owner/roles/${encodeURIComponent(leadId)}/edit-any`, { json: { edit_any: true } });
    // edit_any is still stored but grants nothing: a task the owner created is not this agent's to change.
    const ownerTask = await owner.json<{ id: string; rev: number; result: string }>('/api/owner/tasks', { json: { title: 'Owner item for lead', role: 'lead' } });
    await assert.rejects(
      () => call(agent, 'save_task', { id: ownerTask.id, rev: ownerTask.rev, result: 'lead with edit_any tried', claimed_role: 'lead' }),
      (e: unknown) => {
        assert.equal(err(e).error, 'forbidden');
        assert.match(err(e).message, /is not yours/);
        return true;
      },
    );
    assert.equal(get<{ result: string }>(env.svc.db, 'SELECT result FROM task WHERE id = ?', ownerTask.id)!.result, ownerTask.result);
    const edited = await call<{ result: string }>(agent, 'save_task', { id: internTask.id, rev: internTask.rev, result: 'lead helped', claimed_role: 'lead' });
    assert.equal(edited.result, 'lead helped');
    const ev = get<{ claimed_role: string; data: string }>(
      env.svc.db,
      "SELECT claimed_role, data FROM event WHERE action = 'task.updated' AND summary LIKE '%Owned by intern%' ORDER BY id DESC LIMIT 1",
    )!;
    assert.equal(ev.claimed_role, 'lead');
    assert.equal(JSON.parse(ev.data).owner_role, 'intern');
  });

  it('lets only the orchestrator (or the owner) change a rules set; until one is set, only the owner, and an agent is refused with no_orchestrator (#565)', async () => {
    await owner.json(`/api/owner/connections/${encodeURIComponent(clientId)}/roles`, { json: { roles: ['lead', 'intern'], confirm: true } });
    // No orchestrator yet: no ordinary agent gains the orchestrator's rights meanwhile, and the refusal says why.
    const textBefore = (await call<{ text: string }>(agent, 'get', { type: 'rules' })).text;
    await assert.rejects(
      () => call(agent, 'update_rules', { text: 'Set up before an orchestrator.', claimed_role: 'intern' }),
      (e: unknown) => {
        const body = err(e) as { error: string; message: string; no_orchestrator?: boolean };
        assert.equal(body.error, 'forbidden');
        assert.equal(body.no_orchestrator, true);
        assert.match(body.message, /only the owner can make this change/);
        return true;
      },
    );
    assert.equal((await call<{ text: string }>(agent, 'get', { type: 'rules' })).text, textBefore, 'the rules are unchanged');
    const refused = get<{ detail: string }>(
      env.svc.db,
      "SELECT detail FROM oauth_diag WHERE step = 'role_check' AND outcome = 'rejected' AND detail LIKE '%edit_rules%' ORDER BY id DESC LIMIT 1",
    );
    assert.ok(refused, 'expected a rejected audit for edit_rules');
    assert.equal(JSON.parse(refused.detail).no_orchestrator, true);
    // The owner still changes them.
    const ownerRules = await call<{ rev: number }>(agent, 'get', { type: 'rules' });
    await owner.json('/api/owner/rules', { json: { text: 'Set up by the owner before an orchestrator.', rev: ownerRules.rev } });
    assert.match((await call<{ text: string }>(agent, 'get', { type: 'rules' })).text, /Set up by the owner/);

    // The old setup (lead marked edit_any, from the previous test) stays, and the owner also ticks the lead agent as the orchestrator.
    assert.equal(get<{ edit_any: number }>(env.svc.db, 'SELECT edit_any FROM role WHERE id = ?', leadId)!.edit_any, 1);
    const leadAgent = await owner.json<{ id: string; slug: string }>('/api/owner/agents', { json: { name: 'Lead agent', slug: 'lead-agent', platform: clientId } });
    await owner.json(`/api/owner/agents/${encodeURIComponent(leadAgent.id)}/orchestrator`, { json: { orchestrator: true } });

    await assert.rejects(
      () => call(agent, 'update_rules', { text: 'Intern must not change rules.', claimed_role: 'intern' }),
      (e: unknown) => {
        assert.equal(err(e).error, 'forbidden');
        assert.match(err(e).message, /working rules/i);
        return true;
      },
    );
    await assert.rejects(
      () => call(agent, 'update_rules', { slug: 'test-rules', text: 'A second set.', title: 'Test rules', claimed_role: 'intern' }),
      (e: unknown) => {
        assert.equal(err(e).error, 'forbidden');
        return true;
      },
    );
    // edit_any grants nothing: the lead role without the orchestrator agent is refused as well.
    await assert.rejects(
      () => call(agent, 'update_rules', { text: 'Lead without the orchestrator agent.', claimed_role: 'lead' }),
      (e: unknown) => {
        assert.equal(err(e).error, 'forbidden');
        assert.match(err(e).message, /working rules/i);
        return true;
      },
    );
    const current = await call<{ rev: number }>(agent, 'get', { type: 'rules' });
    const updated = await call<{ text: string; warnings?: Warning[] }>(agent, 'update_rules', { text: 'Lead may change the working rules.', rev: current.rev, claimed_role: 'lead', agent: 'lead-agent' });
    assert.match(updated.text, /Lead may change/);
    assert.ok(!updated.warnings?.some((w) => w.code === 'no_orchestrator'));
    const created = await call<{ slug: string; is_default: boolean }>(agent, 'update_rules', { slug: 'lead-extra', text: 'Extra set.', title: 'Lead extra', claimed_role: 'lead', agent: 'lead-agent' });
    assert.equal(created.slug, 'lead-extra');
    assert.equal(created.is_default, false);
  });

  it('accepts a write with no claimed_role in enforce, and takes the old role argument as a plain synonym in warn', async () => {
    // A role grants nothing (decision 0014), so naming none is fine in enforce too; the write is recorded without one.
    const noAuthor = await call<{ id: string; title: string; warnings?: Warning[] }>(agent, 'save_task', { title: 'No author' });
    assert.equal(noAuthor.title, 'No author');
    assert.ok(!noAuthor.warnings?.some((w) => w.code === 'role_not_found'));
    const ev = get<{ claimed_role: string | null; connection_id: string }>(
      env.svc.db,
      "SELECT claimed_role, connection_id FROM event WHERE action = 'task.created' AND entity_id = ?",
      noAuthor.id,
    )!;
    assert.equal(ev.claimed_role, null);
    assert.equal(ev.connection_id, clientId);

    await owner.json('/api/owner/settings/role-enforcement', { json: { mode: 'warn' } });
    const claimed = await call<{ id: string; status: string; warnings?: Warning[] }>(agent, 'save_task', { title: 'To claim', role: 'lead', claimed_role: 'lead' });
    const out = await call<{ status: string; claimed_by: { role: string | null } | null; warnings?: Warning[] }>(agent, 'claim_task', { id: claimed.id, role: 'lead' });
    assert.equal(out.status, 'in_progress');
    assert.equal(out.claimed_by?.role, 'lead');
    assert.ok(!out.warnings?.some((w) => w.code === 'role_synonym_deprecated'), 'the synonym is no longer reported');
  });

  it('in warning mode, claim_task with an unknown claimed_role and no role proceeds with a warning', async () => {
    await owner.json('/api/owner/settings/role-enforcement', { json: { mode: 'warn' } });
    const task = await call<{ id: string }>(agent, 'save_task', { title: 'Claim with unknown role', role: 'lead', claimed_role: 'lead' });
    const out = await call<{ id: string; status: string; claimed_by: { role: string | null } | null; warnings?: Warning[] }>(
      agent,
      'claim_task',
      { id: task.id, claimed_role: 'no-such-role' },
    );
    assert.equal(out.status, 'in_progress');
    assert.ok(out.warnings?.some((w) => w.code === 'role_not_found'), 'expected a role_not_found warning');
    assert.equal(out.claimed_by?.role, 'no-such-role');
  });


  it('in enforce mode, claim_task with an unknown claimed_role and no role proceeds with a role_not_found warning, as in warn', async () => {
    await owner.json(`/api/owner/connections/${encodeURIComponent(clientId)}/roles`, { json: { roles: ['lead'], confirm: true } });
    if (otherClientId) {
      await owner.json(`/api/owner/connections/${encodeURIComponent(otherClientId)}/roles`, { json: { roles: ['intern'], confirm: true } });
    }
    await owner.json('/api/owner/settings/role-enforcement', { json: { mode: 'enforce' } });
    try {
      const task = await call<{ id: string }>(agent, 'save_task', { title: 'Claim unknown in enforce', role: 'lead', claimed_role: 'lead' });
      const out = await call<{ status: string; claimed_by: { role: string | null } | null; warnings?: Warning[] }>(
        agent,
        'claim_task',
        { id: task.id, claimed_role: 'no-such-role' },
      );
      assert.equal(out.status, 'in_progress');
      const w = out.warnings?.find((x) => x.code === 'role_not_found');
      assert.ok(w, 'expected a role_not_found warning');
      assert.match(w.message, /role not found: no-such-role/);
      assert.equal(out.claimed_by?.role, 'no-such-role');
    } finally {
      await owner.json('/api/owner/settings/role-enforcement', { json: { mode: 'warn' } });
    }
  });

  it('lets the owner write as before, and a role removed from the list still writes in enforce', async () => {
    const created = await owner.json<{ id: string; title: string }>('/api/owner/tasks', { json: { title: 'Owner task', role: 'lead' } });
    assert.equal(created.title, 'Owner task');

    await owner.json(`/api/owner/connections/${encodeURIComponent(clientId)}/roles`, { json: { roles: ['intern'], confirm: true } });
    // The second connection from the prefill test is still unconfirmed; confirm it so enforce can be turned on without an override.
    await owner.json(`/api/owner/connections/${encodeURIComponent(otherClientId)}/roles`, { json: { roles: ['intern'], confirm: true } });
    await owner.json('/api/owner/settings/role-enforcement', { json: { mode: 'enforce' } });
    const afterRemoval = await call<{ id: string; title: string; warnings?: Warning[] }>(agent, 'save_task', { title: 'Lead after removal', role: 'lead', claimed_role: 'lead' });
    assert.equal(afterRemoval.title, 'Lead after removal');
    assert.ok(!afterRemoval.warnings?.some((w) => w.code === 'role_not_found'));
    const ev = get<{ claimed_role: string; data: string }>(env.svc.db, "SELECT claimed_role, data FROM event WHERE action = 'task.created' AND entity_id = ?", afterRemoval.id)!;
    assert.equal(ev.claimed_role, 'lead');
    assert.equal(JSON.parse(ev.data).owner_role, 'lead');
  });

  it('clears a purged role from allow-lists', async () => {
    const extra = await owner.json<{ id: string; slug: string }>('/api/owner/roles', { json: { name: 'Temp', slug: 'temp' } });
    await owner.json(`/api/owner/connections/${encodeURIComponent(clientId)}/roles`, { json: { roles: ['intern', 'temp'], confirm: true } });
    await owner.json('/api/owner/archive', { json: { type: 'role', id: extra.id } });
    await owner.json('/api/owner/purge', { json: { type: 'role', id: extra.id } });
    const list = await owner.json<{ connections: { client_id: string; roles: { slug: string }[] }[] }>('/api/owner/connections');
    const grok = list.connections.find((c) => c.client_id === clientId)!;
    assert.ok(!grok.roles.some((r) => r.slug === 'temp'));
  });

  it('keeps a rejected role_check audit row after the write transaction rolls back (#80)', async () => {
    await owner.json(`/api/owner/connections/${encodeURIComponent(clientId)}/roles`, { json: { roles: ['lead', 'intern'], confirm: true } });
    await owner.json(`/api/owner/roles/${encodeURIComponent(leadId)}/edit-any`, { json: { edit_any: false } });
    await owner.json('/api/owner/settings/role-enforcement', { json: { mode: 'enforce' } });

    const leadTask = await owner.json<{ id: string; rev: number; result: string | null }>('/api/owner/tasks', {
      json: { title: 'Lead item for #80', role: 'lead' },
    });
    const rejectedCount = (reason: string) => get<{ n: number }>(
      env.svc.db,
      "SELECT count(*) AS n FROM oauth_diag WHERE step = 'role_check' AND outcome = 'rejected' AND detail LIKE ?",
      `%"${reason}"%`,
    )!.n;
    const notYoursBefore = rejectedCount('task_not_yours');
    // The owner created this task, so the agent may comment on it but not change it (decision 0014).
    await assert.rejects(
      () => call(agent, 'save_task', { id: leadTask.id, rev: leadTask.rev, result: 'intern must not write this', claimed_role: 'intern' }),
      (e: unknown) => {
        assert.equal(err(e).error, 'forbidden');
        return true;
      },
    );
    const others = get<{ outcome: string; detail: string }>(
      env.svc.db,
      "SELECT outcome, detail FROM oauth_diag WHERE step = 'role_check' AND outcome = 'rejected' AND detail LIKE '%task_not_yours%' ORDER BY id DESC LIMIT 1",
    );
    assert.ok(others, 'expected a persisted rejected audit for task_not_yours');
    assert.equal(JSON.parse(others.detail).reason, 'task_not_yours');
    assert.equal(rejectedCount('task_not_yours'), notYoursBefore + 1, 'this rejection is persisted');
    const unchanged = get<{ result: string | null }>(env.svc.db, 'SELECT result FROM task WHERE id = ?', leadTask.id)!;
    assert.equal(unchanged.result, leadTask.result);

    // An orchestrator is set (the rules test), and this call does not speak for it.
    assert.ok(get(env.svc.db, 'SELECT 1 FROM agent WHERE member_id = ? AND orchestrator = 1 AND archived_at IS NULL', memberId));
    const beforeRules = await call<{ text: string }>(agent, 'get', { type: 'rules' });
    const rulesBefore = rejectedCount('edit_rules');
    await assert.rejects(
      () => call(agent, 'update_rules', { text: 'Intern must not change the working rules.', claimed_role: 'intern' }),
      (e: unknown) => {
        assert.equal(err(e).error, 'forbidden');
        return true;
      },
    );
    const rules = get<{ outcome: string; detail: string }>(
      env.svc.db,
      "SELECT outcome, detail FROM oauth_diag WHERE step = 'role_check' AND outcome = 'rejected' AND detail LIKE '%edit_rules%' ORDER BY id DESC LIMIT 1",
    );
    assert.ok(rules, 'expected a persisted rejected audit for edit_rules');
    assert.equal(JSON.parse(rules.detail).reason, 'edit_rules');
    assert.equal(rejectedCount('edit_rules'), rulesBefore + 1, 'this rejection is persisted');
    const afterRules = await call<{ text: string }>(agent, 'get', { type: 'rules' });
    assert.equal(afterRules.text, beforeRules.text);

    await owner.json('/api/owner/settings/role-enforcement', { json: { mode: 'warn' } });
  });
});
