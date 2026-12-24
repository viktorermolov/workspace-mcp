import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { it } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { getConnection, hasActivityBesidesApproval, qualifiesAsEmptyDuplicate } from '../src/auth/connections.ts';
import { archiveOldAuditEvents } from '../src/backup/audit-retention.ts';
import { buildExport, importExport, readExport } from '../src/backup/export.ts';
import { changes } from '../src/domain/views.ts';
import { DomainError, recordEvent } from '../src/domain/core.ts';
import { all, backupTo, get, openDatabase, run, runAppMigrations, tx, type DB } from '../src/db/db.ts';
import { migrations } from '../src/db/schema.ts';
import { ensureOwnerMember, saveDocument, saveProject, saveRole } from '../src/domain/entities.ts';
import { saveRoutine } from '../src/domain/routines.ts';
import { requireTask } from '../src/domain/tasks.ts';
import { taskCommentNoticeData, noticeTaskClosed, taskCreator } from '../src/domain/task-notices.ts';
import { call, connectAgent, registerOwner, signIn, startService } from './helpers/harness.ts';

it('retention never archives the five identity and closure fact shapes', async () => {
  const env = await startService({ adminChannel: false });
  try {
    const db = env.svc.db;
    const owner = { kind: 'owner' as const, memberId: ensureOwnerMember(db).id };
    const protectedIds = tx(db, () => [
      recordEvent(db, owner, 'agent', 'agt_retention_fixture', 'agent.created', 'Agent identity fact').id,
      recordEvent(db, owner, 'connection', 'connect_retention_fixture', 'connection.renamed', 'Platform identity fact').id,
      recordEvent(db, { ...owner, connectionId: 'fixed_synthetic_connection' }, 'audit', null, 'audit.fixture', 'Carries a connection ID').id,
      recordEvent(db, { ...owner, agent: 'historical-synthetic-agent' }, 'audit', null, 'audit.fixture', 'Carries a historical agent slug').id,
      recordEvent(db, owner, 'task', 'task_retention_fixture', 'task.closed', 'First closure delivery fact').id,
    ]);
    const ordinary = tx(db, () => Array.from({ length: 6 }, () =>
      recordEvent(db, owner, 'audit', null, 'audit.fixture', 'Eligible synthetic event').id));
    const file = path.join(env.dataDir, 'identity-retention.jsonl');
    const result = archiveOldAuditEvents(db, owner, 2, file);
    assert.ok(result.archived >= 2);
    const [, ...archived] = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { id: number });
    assert.ok(archived.some((row) => ordinary.includes(row.id)), 'eligible old events actually leave the live journal');
    for (const id of protectedIds) {
      assert.ok(get(db, 'SELECT id FROM event WHERE id = ?', id), `protected event ${id} stays live`);
      assert.ok(!archived.some((row) => row.id === id), `protected event ${id} is not in the archive`);
    }
  } finally {
    await env.close();
  }
});

it('audits representative owner actions without persisting setup codes, key material or OAuth secrets', async () => {
  const env = await startService();
  try {
    const { browser, authenticator } = await registerOwner(env);
    const { code } = await browser.json('/api/owner/passkeys/code', { method: 'POST' });
    await registerOwner(env, browser, undefined, 'recovery');
    const { passkeys } = await browser.json('/api/owner/passkeys');
    assert.equal(passkeys.length, 2);
    await browser.json(`/api/owner/passkeys/${passkeys[0].id}/rename`, { json: { name: 'private device label' } });
    await browser.json(`/api/owner/passkeys/${passkeys[1].id}`, { method: 'DELETE' });
    await browser.json('/api/auth/sign-out', { json: {} });
    await signIn(env, authenticator, browser);

    const manual = await browser.json('/api/owner/clients', {
      json: { name: 'Audit OAuth client', redirect_uris: ['https://example.test/owner-only-callback'], confidential: true },
    });
    assert.ok(manual.client_secret);
    const { client: agent } = await connectAgent(env, browser, 'Audit agent connection');
    try {
      const { connections } = await browser.json('/api/owner/connections');
      const connection = connections.find((row: { name: string }) => row.name === 'Audit agent connection');
      await browser.json(`/api/owner/connections/${encodeURIComponent(connection.client_id)}/rename`, { json: { name: 'Renamed connection' } });
      const { name } = await browser.json('/api/owner/backups', { method: 'POST' });
      assert.equal((await browser.fetch(`/api/owner/backups/${name}/download`)).status, 200);
      assert.equal((await browser.fetch('/api/owner/export')).status, 200);
      const records = all<{ action: string; data: string; summary: string }>(env.svc.db, 'SELECT action, data, summary FROM event ORDER BY id');
      const actions = records.map((row) => row.action);
      for (const action of [
        'passkey.added', 'passkey.code_issued', 'passkey.renamed', 'passkey.deleted', 'session.signed_in', 'session.signed_out',
        'oauth.client_created', 'oauth.consent', 'oauth.token_issued', 'connection.renamed',
        'backup.created', 'backup.downloaded', 'workspace.exported',
      ]) assert.ok(actions.includes(action), `missing ${action}`);
      const flat = JSON.stringify(records);
      for (const secret of [code, manual.client_secret, 'https://example.test/owner-only-callback', 'private device label', passkeys[0].id]) {
        assert.ok(!flat.includes(secret));
      }
      assert.deepEqual(JSON.parse(records.find((row) => row.action === 'connection.renamed')!.data), {
        before: { name: 'Audit agent connection', sole_agent: false }, after: { name: 'Renamed connection', sole_agent: false },
      });
      const ownerLog = await browser.json('/api/owner/log/latest');
      assert.deepEqual(ownerLog.events.find((row: { action: string }) => row.action === 'connection.renamed')?.audit, {
        before: { name: 'Audit agent connection' }, after: { name: 'Renamed connection' }, irreversible: false,
      });
      assert.ok(ownerLog.events.every((row: object) => !Object.hasOwn(row, 'data')));
      const { member_id: memberId } = await browser.json('/api/owner/me');
      const portable = readExport(buildExport(env.svc.db, memberId).zip).data;
      const privateTypes = new Set(['session', 'passkey', 'oauth']);
      assert.ok(portable.tables.event!.every((row) => !privateTypes.has(String(row.entity_type))));
      assert.ok(portable.tables.event!.some((row) => row.action === 'connection.renamed'));

      const feed = await call(agent, 'changes', { entity_type: 'connection', action: 'connection.renamed', actor_kind: 'owner', since: '2026-01-01T00:00:00Z' });
      assert.deepEqual(feed.events.map((e: { action: string }) => e.action), ['connection.renamed']);
      const authEvents = await browser.json('/api/owner/log/latest?entity_type=oauth&actor_kind=system');
      assert.ok(authEvents.events.length > 0);
      assert.ok(authEvents.events.every((e: { entity_type: string; actor_kind: string }) => e.entity_type === 'oauth' && e.actor_kind === 'system'));
      assert.doesNotMatch(JSON.stringify(feed), /Renamed connection/);
    } finally {
      await agent.close();
    }
  } finally {
    await env.close();
  }
});


it('archives old audit rows before pruning, discloses the gap and preserves the mutation guard', async () => {
  const env = await startService();
  try {
    const { browser } = await registerOwner(env);
    const { member_id: memberId } = await browser.json('/api/owner/me');
    const db = env.svc.db;
    const actor = { kind: 'owner' as const, memberId };
    const pinned = tx(db, () => recordEvent(db, { ...actor, kind: 'agent', agent: 'old-agent' }, 'task', 'task-old', 'task.created', 'Operational fact'));
    for (let i = 0; i < 5; i++) tx(db, () => recordEvent(db, actor, 'audit', null, 'audit.fixture', 'Fixture'));
    const previous = all<{ id: number }>(db, 'SELECT id FROM event ORDER BY id');
    const eligible = previous.filter((row) => row.id !== pinned.id);
    const archive = path.join(env.dataDir, 'private-audit.jsonl');
    fs.writeFileSync(archive, 'existing archive');
    assert.throws(() => archiveOldAuditEvents(db, actor, 3, archive), /EEXIST/);
    assert.deepEqual(all(db, 'SELECT id FROM event ORDER BY id'), previous);
    assert.equal(fs.readFileSync(archive, 'utf8'), 'existing archive');
    fs.unlinkSync(archive);
    const result = archiveOldAuditEvents(db, actor, 3, archive);
    assert.deepEqual(result, { archived: eligible.length - 2, remaining: 3, more: false });
    const [header, ...rows] = fs.readFileSync(archive, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(fs.statSync(archive).mode & 0o777, 0o600);
    assert.deepEqual(rows.map((row) => row.id), eligible.slice(0, -2).map((row) => row.id));
    assert.equal(header.archived_through, rows.at(-1).id);
    assert.ok(all<{ id: number }>(db, 'SELECT id FROM event').some((row) => row.id === pinned.id));
    assert.ok(changes(db, memberId, { cursor: 0 }).events.some((row) => row.id === pinned.id));
    assert.equal(changes(db, memberId, { cursor: 0 }).history_pruned_through, header.archived_through);
    assert.equal(changes(db, memberId, { cursor: header.archived_through }).history_pruned_through, undefined);
    assert.equal((await browser.json('/api/owner/log/latest')).history_pruned_through, header.archived_through);
    const { data } = readExport(buildExport(db, memberId).zip);
    assert.equal(data.member?.event_pruned_through, header.archived_through);
    const exportedIds = new Set((data.tables.event ?? []).map((row) => Number(row.id)));
    for (const row of rows) assert.equal(exportedIds.has(row.id), false, `pruned event ${row.id} is not in the portable export`);
    assert.equal(exportedIds.has(pinned.id), true);
    assert.equal(JSON.stringify(data).includes('private-audit.jsonl'), false);
    assert.throws(() => db.exec('DELETE FROM event'), /append-only/);
    assert.throws(() => db.exec("UPDATE event SET summary = 'changed'"), /append-only/);
  } finally {
    await env.close();
  }
});

it('compensates task priorities and agent roles without rewriting history or granting new permissions', async () => {
  const env = await startService();
  try {
    const { browser } = await registerOwner(env);
    const db = env.svc.db;
    const dev = await browser.json('/api/owner/roles', { json: { name: 'Developer', slug: 'developer' } });
    const reviewer = await browser.json('/api/owner/roles', { json: { name: 'Reviewer', slug: 'reviewer' } });
    const task = await browser.json('/api/owner/tasks', { json: { title: 'Prepare change', role: 'developer', priority: 'normal' } });
    await browser.json('/api/owner/tasks', { json: { id: task.id, rev: task.rev, priority: 'high' } });
    const original = all<{ id: number; data: string }>(db, "SELECT id, data FROM event WHERE action = 'task.updated' AND entity_id = ?", task.id)[0]!;
    const { client } = await connectAgent(env, browser, 'Restricted platform');
    try {
      const { connections } = await browser.json('/api/owner/connections');
      const platform = connections.find((c: { name: string }) => c.name === 'Restricted platform').client_id;
      await browser.json(`/api/owner/connections/${encodeURIComponent(platform)}/roles`, { json: { roles: [dev.id, reviewer.id] } });
      await browser.json('/api/owner/settings/role-enforcement', { json: { mode: 'enforce', override: true } });
      const settings = all<{ data: string }>(db, "SELECT data FROM event WHERE action = 'settings.role_enforcement' ORDER BY id DESC")[0]!;
      const delta = JSON.parse(settings.data);
      assert.equal(delta.before.mode, 'warn');
      assert.equal(delta.after.mode, 'enforce');
      // A role grants nothing in enforce either (decision 0014): the owner's task is not this agent's, whichever role it names.
      await assert.rejects(call(client, 'rollback_event', { event_id: original.id, claimed_role: 'reviewer' }), /is not yours/);
      await assert.rejects(call(client, 'rollback_event', { event_id: original.id, claimed_role: 'developer' }), /is not yours/);
      assert.equal(get<{ priority: string }>(db, 'SELECT priority FROM task WHERE id = ?', task.id)!.priority, 'high');
      // The orchestrator the owner marks may change any task, so it may roll the change back.
      const orchestrator = await browser.json('/api/owner/agents', { json: { name: 'Audit Orchestrator', slug: 'audit-orchestrator', platform } });
      await browser.json(`/api/owner/agents/${encodeURIComponent(orchestrator.id)}/orchestrator`, { json: { orchestrator: true } });
      const restored = await call(client, 'rollback_event', { event_id: original.id, claimed_role: 'developer', agent: 'audit-orchestrator' });
      assert.equal(restored.priority, 'normal');
      const taskEvents = all<{ id: number; data: string }>(db, "SELECT id, data FROM event WHERE action = 'task.updated' AND entity_id = ? ORDER BY id", task.id);
      assert.deepEqual(taskEvents[0], original);
      assert.equal(JSON.parse(taskEvents[1]!.data).reverts_event_id, original.id);
      assert.equal((await browser.fetch(`/api/owner/log/${original.id}/rollback`, { method: 'POST' })).status, 409);

      const ownerAgent = await browser.json('/api/owner/agents', { json: { name: 'Audit Test Agent', slug: 'audit-test', platform, roles: [dev.id] } });
      await browser.json('/api/owner/agents', { json: { id: ownerAgent.id, rev: ownerAgent.rev, roles: [reviewer.id] } });
      const event = all<{ id: number }>(db, "SELECT id FROM event WHERE action = 'agent.updated' AND entity_id = ?", ownerAgent.id)[0]!;
      const restoredAgent = await browser.json(`/api/owner/log/${event.id}/rollback`, { method: 'POST' });
      assert.deepEqual(restoredAgent.roles.map((r: { id: string }) => r.id), [dev.id]);
      const logged = all<{ data: string }>(db, "SELECT data FROM event WHERE action = 'agent.updated' AND entity_id = ? ORDER BY id DESC", ownerAgent.id)[0]!;
      assert.equal(JSON.parse(logged.data).reverts_event_id, event.id);

      const prerequisite = await browser.json('/api/owner/tasks', { json: { title: 'Prerequisite' } });
      const leaf = await browser.json('/api/owner/tasks', { json: { title: 'Audit dependent' } });
      await browser.json('/api/owner/tasks', { json: { id: leaf.id, rev: leaf.rev, parent_id: prerequisite.id, depends_on: [prerequisite.id] } });
      const structure = all<{ id: number }>(db, "SELECT id FROM event WHERE action = 'task.updated' AND entity_id = ?", leaf.id)[0]!;
      const reverted = await browser.json(`/api/owner/log/${structure.id}/rollback`, { method: 'POST' });
      assert.equal(reverted.parent_id, null);
      assert.deepEqual(reverted.depends_on, []);
      await browser.json('/api/owner/tasks', { json: { id: leaf.id, rev: reverted.rev, description: 'private free-form task content' } });
      assert.ok(!JSON.stringify(all(db, 'SELECT data FROM event WHERE entity_id = ?', leaf.id)).includes('private free-form task content'));

      await browser.json('/api/owner/archive', { json: { type: 'task', id: leaf.id } });
      const archived = all<{ id: number }>(db, "SELECT id FROM event WHERE action = 'task.archived' AND entity_id = ?", leaf.id)[0]!;
      const unarchived = await browser.json(`/api/owner/log/${archived.id}/rollback`, { method: 'POST' });
      assert.equal(unarchived.archived, false);
      await browser.json('/api/owner/archive', { json: { type: 'task', id: leaf.id } });
      await browser.json('/api/owner/purge', { json: { type: 'task', id: leaf.id } });
      const deleted = all<{ id: number; data: string }>(db, "SELECT id, data FROM event WHERE action = 'task.deleted' AND entity_id = ?", leaf.id)[0]!;
      assert.equal(JSON.parse(deleted.data).irreversible, true);
      assert.equal((await browser.fetch(`/api/owner/log/${deleted.id}/rollback`, { method: 'POST' })).status, 400);
    } finally {
      await client.close();
    }
  } finally {
    await env.close();
  }
});

it('captures settings and webhook configuration changes without storing endpoint or authorization data', async () => {
  const env = await startService();
  try {
    const { browser } = await registerOwner(env);
    const role = await browser.json('/api/owner/roles', { json: { name: 'Audit receiver', slug: 'audit-receiver' } });
    const hook = await browser.json('/api/owner/webhooks', {
      json: { role: 'audit-receiver', url: 'https://example.test/owner-only-endpoint?token=destination-secret', authorization: 'Bearer header-secret', events: ['task.assigned'] },
    });
    await browser.json('/api/owner/webhooks', {
      json: { id: hook.id, enabled: false, authorization: null, url: 'https://example.test/changed-owner-endpoint' },
    });
    await browser.json(`/api/owner/webhooks/${hook.id}`, { method: 'DELETE' });
    const eventsBefore = all<{ id: number }>(env.svc.db, 'SELECT id FROM event ORDER BY id');
    const cursor = eventsBefore.at(-1)!.id;
    await browser.json('/api/owner/changes/reviewed', { json: { up_to: cursor } });
    await browser.json('/api/owner/changes/reviewed', { json: { up_to: cursor } });

    const log = await browser.json('/api/owner/log/latest');
    const rows = log.events.filter((e: { action: string }) => e.action === 'settings.changes_reviewed');
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].audit, { before: { cursor: 0 }, after: { cursor }, irreversible: false });
    const updated = log.events.find((e: { action: string }) => e.action === 'webhook.updated');
    assert.deepEqual(updated.audit, {
      before: { exists: true, enabled: true, role_id: role.id, authorization_configured: true },
      after: { exists: true, enabled: false, role_id: role.id, authorization_configured: false },
      irreversible: true,
    });
    const deleted = log.events.find((e: { action: string }) => e.action === 'webhook.deleted');
    assert.deepEqual(deleted.audit.after, { exists: false });
    assert.equal(deleted.audit.irreversible, true);
    const persisted = all(env.svc.db, "SELECT data, summary FROM event WHERE entity_type = 'webhook'");
    assert.doesNotMatch(JSON.stringify([log, persisted]), /owner-only-endpoint|changed-owner-endpoint|destination-secret|header-secret/);
  } finally {
    await env.close();
  }
});

function editPortableAuditFixture(zip: Uint8Array, edit: (tables: Record<string, Record<string, unknown>[]>) => void) {
  const files = unzipSync(zip);
  const workspace = JSON.parse(Buffer.from(files['workspace.json']!).toString()) as {
    tables: Record<string, Record<string, unknown>[]>;
  };
  const manifest = JSON.parse(Buffer.from(files['manifest.json']!).toString()) as { files: Record<string, string> };
  edit(workspace.tables);
  files['workspace.json'] = strToU8(JSON.stringify(workspace));
  manifest.files['workspace.json'] = createHash('sha256').update(files['workspace.json']).digest('hex');
  files['manifest.json'] = strToU8(JSON.stringify(manifest));
  return zipSync(files);
}

it('backfills agent slug history from pre-upgrade events and checkpoints and transfers it in portable exports', () => {
  const source = openDatabase(':memory:');
  const target = openDatabase(':memory:');
  const legacyTarget = openDatabase(':memory:');
  const index = migrations.findIndex((m) => m.id === 19);
  assert.notEqual(index, -1);
  const [migration] = migrations.splice(index, 1);
  try {
    try {
      assert.equal(migration?.name, 'agent-slug-history');
      runAppMigrations(source);
    } finally {
      migrations.splice(index, 0, migration!);
    }
    const sourceOwner = ensureOwnerMember(source);
    const owner = { kind: 'owner' as const, memberId: sourceOwner.id };
    const sourceRole = saveRole(source, owner, { name: 'History', slug: 'history' });
    tx(source, () => recordEvent(source, { ...owner, agent: 'old-event-agent' }, 'audit', null, 'audit.fixture', 'Historical event'));
    run(source, `INSERT INTO checkpoint (id, member_id, role_id, done, stopped_at, next, actor_kind, created_at, agent)
      VALUES ('cpt_history', ?, ?, '', '', '', 'owner', '2026-01-01T00:00:00.000Z', 'old-checkpoint-agent')`, owner.memberId, sourceRole.id);
    assert.equal(runAppMigrations(source), 1);
    // A later write updates the derived fact even though it is not doing agent management.
    tx(source, () => recordEvent(source, { ...owner, agent: 'later-agent' }, 'audit', null, 'audit.fixture', 'Later event'));

    const slugs = (db: DB, memberId: string) =>
      all<{ slug: string }>(db, 'SELECT slug FROM agent_slug_history WHERE member_id = ? ORDER BY slug', memberId).map((row) => row.slug);
    const history = ['later-agent', 'old-checkpoint-agent', 'old-event-agent'];
    assert.deepEqual(slugs(source, owner.memberId), history);
    assert.throws(() => run(source, "DELETE FROM event WHERE agent = 'old-event-agent'"), /append-only/);

    for (const db of [target, legacyTarget]) runAppMigrations(db);
    const { zip } = buildExport(source, owner.memberId);
    const legacyZip = editPortableAuditFixture(zip, (tables) => { delete tables.agent_slug_history; });
    const explicitFactsZip = editPortableAuditFixture(zip, (tables) => {
      // Simulates portable facts that outlive their source events. This is not an actual prune.
      tables.event = (tables.event ?? []).filter((row) => row.agent !== 'old-event-agent');
    });
    const targetOwner = ensureOwnerMember(target);
    const legacyOwner = ensureOwnerMember(legacyTarget);
    importExport(target, targetOwner.id, explicitFactsZip);
    importExport(legacyTarget, legacyOwner.id, legacyZip);
    assert.equal(all(target, "SELECT 1 FROM event WHERE agent = 'old-event-agent'").length, 0);
    assert.deepEqual(slugs(target, targetOwner.id), history);
    assert.deepEqual(slugs(legacyTarget, legacyOwner.id), history);
  } finally {
    source.close();
    target.close();
    legacyTarget.close();
  }
});

it('retains the original task creator and deduplicates closure after journal-independent export', () => {
  const source = openDatabase(':memory:');
  const target = openDatabase(':memory:');
  const legacyTarget = openDatabase(':memory:');
  const index = migrations.findIndex((m) => m.id === 20);
  assert.notEqual(index, -1);
  const [migration] = migrations.splice(index, 1);
  try {
    try {
      assert.equal(migration?.name, 'task-notice-facts');
      runAppMigrations(source);
    } finally {
      migrations.splice(index, 0, migration!);
    }
    const sourceOwner = ensureOwnerMember(source);
    const owner = { kind: 'owner' as const, memberId: sourceOwner.id };
    const maker = { kind: 'agent' as const, memberId: owner.memberId, agent: 'old-task-maker' };
    const at = '2026-01-01T00:00:00.000Z';
    for (const id of ['t_known', 't_unnamed']) run(source, `INSERT INTO task (id, member_id, title, status, created_by_kind, created_at, updated_at)
      VALUES (?, ?, 'Legacy task', 'done', 'agent', ?, ?)`, id, owner.memberId, at, at);
    tx(source, () => recordEvent(source, maker, 'task', 't_known', 'task.created', 'Task created'));
    tx(source, () => recordEvent(source, { ...maker, agent: undefined }, 'task', 't_unnamed', 'task.created', 'Task created without an agent name'));
    tx(source, () => recordEvent(source, maker, 'task', 't_unnamed', 'task.created', 'A later event must not replace an unnamed creator'));
    tx(source, () => recordEvent(source, owner, 'task', 't_known', 'task.closed', 'Creator already notified'));
    assert.equal(runAppMigrations(source), 1);

    const { zip } = buildExport(source, owner.memberId);
    const factsOnly = editPortableAuditFixture(zip, (tables) => {
      tables.event = (tables.event ?? []).filter((row) => row.action !== 'task.created' && row.action !== 'task.closed');
    });
    const legacyZip = editPortableAuditFixture(zip, (tables) => {
      tables.event?.reverse(); // The earliest event ID wins, not incidental ZIP ordering.
      for (const t of tables.task ?? []) {
        delete t.creator_agent;
        delete t.creator_event_seen;
        delete t.closure_notice_recorded;
      }
    });
    for (const [db, archive] of [[target, factsOnly], [legacyTarget, legacyZip]] as const) {
      runAppMigrations(db);
      const importedOwner = { kind: 'owner' as const, memberId: ensureOwnerMember(db).id };
      importExport(db, importedOwner.memberId, archive);
      const known = requireTask(db, importedOwner.memberId, 't_known');
      const unnamed = requireTask(db, importedOwner.memberId, 't_unnamed');
      assert.equal(taskCreator(db, known)?.agent, maker.agent);
      assert.equal(taskCreator(db, unnamed)?.agent, null);
      assert.equal((taskCommentNoticeData(db, importedOwner, known).creator as { agent: string }).agent, maker.agent);
      const count = () => all(db, "SELECT id FROM event WHERE action = 'task.closed'").length;
      const before = count();
      tx(db, () => noticeTaskClosed(db, importedOwner, known));
      assert.equal(count(), before, 'reopening and closing must not notify the creator again');
      tx(db, () => noticeTaskClosed(db, importedOwner, unnamed));
      tx(db, () => noticeTaskClosed(db, importedOwner, unnamed));
      assert.equal(count(), before + 1, 'a task without its first notice still gets one');
    }
  } finally {
    source.close();
    target.close();
    legacyTarget.close();
  }
});

it('preserves duplicate protection independently from retained connection events', async () => {
  const source = openDatabase(':memory:');
  const portable = openDatabase(':memory:');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'connection-activity-fact-'));
  const index = migrations.findIndex((m) => m.id === 21);
  assert.notEqual(index, -1);
  const [migration] = migrations.splice(index, 1);
  try {
    try {
      assert.equal(migration?.name, 'connection-activity-facts');
      runAppMigrations(source);
    } finally {
      migrations.splice(index, 0, migration!);
    }
    const owner = { kind: 'owner' as const, memberId: ensureOwnerMember(source).id };
    const at = '2026-01-01T00:00:00.000Z';
    const create = (db: DB, member: string, id: string) =>
      run(db, 'INSERT INTO connection (client_id, member_id, name, created_at, approved_at) VALUES (?, ?, ?, ?, ?)', id, member, id, at, at);
    for (const id of ['empty', 'direct', 'entity', 'agent-origin', 'agent-target']) create(source, owner.memberId, id);
    tx(source, () => recordEvent(source, { ...owner, connectionId: 'empty' }, 'connection', 'empty', 'connection.approved', 'Approval alone'));
    tx(source, () => recordEvent(source, { ...owner, connectionId: 'direct' }, 'task', 'task-1', 'task.created', 'Direct activity'));
    tx(source, () => recordEvent(source, owner, 'connection', 'entity', 'connection.renamed', 'Entity activity'));
    tx(source, () => recordEvent(source, { ...owner, agent: 'tracked-agent' }, 'task', 'task-2', 'task.created', 'Named agent activity'));
    run(source, `INSERT INTO agent (id, member_id, client_id, slug, name, rev, created_at, updated_at)
      VALUES ('test-agent-id', ?, 'agent-origin', 'tracked-agent', 'Agent', 1, ?, ?)`, owner.memberId, at, at);
    assert.equal(runAppMigrations(source), 1);
    const has = (db: DB, clientId: string) => hasActivityBesidesApproval(db, getConnection(db, clientId)!);
    assert.equal(qualifiesAsEmptyDuplicate(source, getConnection(source, 'empty')!), true);
    assert.equal(qualifiesAsEmptyDuplicate(source, getConnection(source, 'direct')!), false);
    assert.equal(has(source, 'entity'), true);
    assert.equal(has(source, 'agent-origin'), true);
    run(source, "UPDATE agent SET client_id = 'agent-target' WHERE id = 'test-agent-id'");
    assert.equal(has(source, 'agent-origin'), false);
    assert.equal(has(source, 'agent-target'), true, 'activity follows the agent current assignment');
    run(source, "UPDATE agent SET slug = 'unused-in-events' WHERE id = 'test-agent-id'");
    assert.equal(has(source, 'agent-target'), false, 'no prior activity for the unrelated slug');
    tx(source, () => recordEvent(source, owner, 'agent', 'test-agent-id', 'agent.updated', 'Agent ID activity'));
    assert.equal(has(source, 'agent-target'), true, 'an agent entity event is also evidence');
    tx(source, () => recordEvent(source, owner, 'connection', 'empty', 'connection.renamed', 'New activity after migration'));
    assert.equal(has(source, 'empty'), true);
    assert.throws(() => run(source, 'DELETE FROM event'), /append-only/);

    const file = path.join(dir, 'workspace.sqlite');
    await backupTo(source, file);
    const restored = openDatabase(file);
    try {
      assert.equal(runAppMigrations(restored), 0);
      assert.equal(has(restored, 'direct'), true);
      assert.equal(has(restored, 'agent-target'), true);
    } finally {
      restored.close();
    }

    const { zip } = buildExport(source, owner.memberId);
    assert.equal(readExport(zip).data.tables.connection_activity_fact, undefined, 'portable workspace does not export private connection-state tables');
    runAppMigrations(portable);
    const portableOwner = ensureOwnerMember(portable).id;
    importExport(portable, portableOwner, zip);
    assert.equal(getConnection(portable, 'direct'), undefined, 'portable import does not create or trust any OAuth connection');
    create(portable, portableOwner, 'direct');
    assert.equal(has(portable, 'direct'), true, 'event replay rebuilds history for a subsequently authorized matching platform');
  } finally {
    source.close();
    portable.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('retention is owner-only and keeps routing facts and pending webhook references', async () => {
  const env = await startService();
  try {
    const { browser } = await registerOwner(env);
    const { member_id: memberId } = await browser.json('/api/owner/me');
    const db = env.svc.db;
    const owner = { kind: 'owner' as const, memberId };
    const at = '2026-11-30T00:00:00.000Z';
    const role = saveRole(db, owner, { name: 'Synthetic delivery role' });
    const routing = tx(db, () => recordEvent(db, owner, 'task', 'task_fixture', 'task.created', 'Synthetic routing fact')).id;
    for (let i = 0; i < 4; i++) tx(db, () => recordEvent(db, owner, 'audit', null, 'audit.fixture', 'Older eligible fixture'));
    const pending = tx(db, () => recordEvent(db, owner, 'audit', null, 'audit.fixture', 'Pending signal fixture')).id;
    const recent = tx(db, () => recordEvent(db, owner, 'audit', null, 'audit.fixture', 'Newer than the pending signal')).id;
    for (let i = 0; i < 4; i++) tx(db, () => recordEvent(db, owner, 'audit', null, 'audit.fixture', 'Later eligible fixture'));
    run(db, `INSERT INTO webhook (id, member_id, role_id, url, signing_secret_enc, events, enabled, created_at, updated_at)
      VALUES ('wh_fixture', ?, ?, 'https://example.invalid', 'inert fixture', '[]', 0, ?, ?)`, memberId, role.id, at, at);
    run(db, `INSERT INTO webhook_delivery (id, webhook_id, member_id, status, events, next_attempt_at, created_at)
      VALUES ('wd_fixture', 'wh_fixture', ?, 'pending', ?, ?, ?)`, memberId, JSON.stringify([{ id: pending }]), at, at);
    const file = path.join(env.dataDir, 'protected-audit.jsonl');
    const before = all(db, 'SELECT id FROM event ORDER BY id');
    assert.throws(
      () => archiveOldAuditEvents(db, { kind: 'agent', memberId }, 2, file),
      (e) => e instanceof DomainError && e.code === 'invalid' && /requires an owner/.test(e.message),
    );
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(all(db, 'SELECT id FROM event ORDER BY id'), before);

    const result = archiveOldAuditEvents(db, owner, 2, file);
    assert.ok(result.archived > 2);
    assert.equal(result.more, true, 'the pending reference prevents an otherwise complete prune');
    const [header, ...rows] = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(rows.length, result.archived);
    assert.ok(header.archived_through < pending);
    assert.ok(rows.some((row) => row.action === 'audit.fixture'));
    for (const id of [routing, pending, recent]) {
      assert.ok(get(db, 'SELECT 1 FROM event WHERE id = ?', id));
      assert.ok(rows.every((row) => row.id !== id));
    }
  } finally {
    await env.close();
  }
});

it('records a redacted receipt for a successful owner import', async () => {
  const env = await startService({ adminChannel: false });
  const src = openDatabase(':memory:');
  try {
    const { browser } = await registerOwner(env);
    const { member_id: memberId } = await browser.json('/api/owner/me');
    runAppMigrations(src);
    const sourceMember = ensureOwnerMember(src).id;
    saveRole(src, { kind: 'owner', memberId: sourceMember }, { name: 'Synthetic imported role' });
    const zip = buildExport(src, sourceMember).zip;
    const res = await browser.fetch('/api/owner/import', { method: 'POST', headers: { 'content-type': 'application/zip' }, body: Buffer.from(zip) });
    assert.equal(res.status, 200, await res.text());
    const receipts = all<{ actor_kind: string; data: string }>(env.svc.db,
      "SELECT actor_kind, data FROM event WHERE member_id = ? AND action = 'workspace.imported'", memberId);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0]!.actor_kind, 'owner');
    const data = JSON.parse(receipts[0]!.data);
    assert.deepEqual(data.before, { empty: true });
    assert.equal(data.after.counts.role, 1);
    assert.doesNotMatch(receipts[0]!.data, /Synthetic imported role/);
  } finally {
    src.close();
    await env.close();
  }
});

it('stores compact before/after for a routine and a document version number, not the document body', () => {
  const db = openDatabase(':memory:');
  try {
    runAppMigrations(db);
    const owner = { kind: 'owner' as const, memberId: ensureOwnerMember(db).id };
    const role = saveRole(db, owner, { name: 'Ops', slug: 'ops' });
    const routine = saveRoutine(db, owner, { name: 'Nightly', role: role.id, schedule: '0 0 * * *', timezone: 'UTC' });
    const secretResult = 'do-not-copy-this-run-result';
    saveRoutine(db, owner, { id: routine.id, rev: routine.rev, name: 'Nightly check', last_run_result: secretResult });
    const routineEvent = JSON.parse(get<{ data: string }>(db, "SELECT data FROM event WHERE action = 'routine.updated'")!.data) as {
      before: { name: string; last_run_result: { characters: number } };
      after: { name: string; last_run_result: { characters: number } };
    };
    assert.equal(routineEvent.before.name, 'Nightly');
    assert.equal(routineEvent.after.name, 'Nightly check');
    assert.deepEqual(routineEvent.after.last_run_result, { characters: secretResult.length });
    assert.equal(JSON.stringify(routineEvent).includes(secretResult), false);

    const body = 'full document body that must stay in versions only';
    const created = saveDocument(db, owner, { title: 'Notes', body, attach_to: { type: 'role', id: role.id } });
    saveDocument(db, owner, { id: created.id, rev: created.rev, title: 'Field notes', body: body + ' extra' });
    const documentEvent = JSON.parse(get<{ data: string }>(db, "SELECT data FROM event WHERE action = 'document.updated'")!.data) as {
      before: { title: string; body_version: number };
      after: { title: string; body_version: number };
    };
    assert.equal(documentEvent.before.title, 'Notes');
    assert.equal(documentEvent.after.title, 'Field notes');
    assert.equal(typeof documentEvent.after.body_version, 'number');
    assert.equal(JSON.stringify(documentEvent).includes(body), false);

    const instruction = 'secret instruction body';
    const revised = saveRole(db, owner, { id: role.id, rev: role.rev, instruction });
    const roleEvent = JSON.parse(get<{ data: string }>(db, "SELECT data FROM event WHERE action = 'role.instruction_updated'")!.data) as {
      before: { instruction_version: number };
      after: { instruction_version: number };
    };
    assert.equal(typeof roleEvent.before.instruction_version, 'number');
    assert.equal(typeof roleEvent.after.instruction_version, 'number');
    assert.equal(JSON.stringify(roleEvent).includes(instruction), false);

    const project = saveProject(db, owner, { name: 'Site', slug: 'site', state: 'stopped' });
    const state = 'stopped here with a note that must not be copied in full';
    saveProject(db, owner, { id: project.id, rev: project.rev, state });
    const projectEvent = JSON.parse(get<{ data: string }>(db, "SELECT data FROM event WHERE action = 'project.updated'")!.data) as {
      before: { state: { characters: number } };
      after: { state: { characters: number } };
    };
    assert.deepEqual(projectEvent.before.state, { characters: 'stopped'.length });
    assert.deepEqual(projectEvent.after.state, { characters: state.length });
    assert.equal(JSON.stringify(projectEvent).includes(state), false);
    assert.ok(revised.id);
  } finally {
    db.close();
  }
});

it('refuses to record an audit row outside the change transaction', () => {
  const db = openDatabase(':memory:');
  try {
    runAppMigrations(db);
    const owner = ensureOwnerMember(db);
    assert.throws(
      () => recordEvent(db, { kind: 'owner', memberId: owner.id }, 'audit', null, 'audit.fixture', 'Outside the transaction'),
      /same transaction/,
    );
  } finally {
    db.close();
  }
});
