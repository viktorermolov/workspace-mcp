import assert from 'node:assert/strict';
import { it } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { archiveOldAuditEvents } from '../src/backup/audit-retention.ts';
import { buildExport, readExport } from '../src/backup/export.ts';
import { changes } from '../src/domain/views.ts';
import { DomainError, recordEvent } from '../src/domain/core.ts';
import { all, get, openDatabase, run, runAppMigrations, tx } from '../src/db/db.ts';
import { ensureOwnerMember, saveRole } from '../src/domain/entities.ts';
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
        'passkey.added', 'passkey.renamed', 'passkey.deleted', 'session.signed_in', 'session.signed_out',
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

      const feed = await call(agent, 'changes', { entity_type: 'connection' });
      assert.ok(feed.events.some((e: { action: string }) => e.action === 'connection.renamed'));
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
    for (let i = 0; i < 5; i++) tx(db, () => recordEvent(db, actor, 'audit', null, 'audit.fixture', 'Fixture'));
    const previous = all<{ id: number }>(db, 'SELECT id FROM event ORDER BY id');
    const archive = path.join(env.dataDir, 'private-audit.jsonl');
    fs.writeFileSync(archive, 'existing archive');
    assert.throws(() => archiveOldAuditEvents(db, actor, 3, archive), /EEXIST/);
    assert.deepEqual(all(db, 'SELECT id FROM event ORDER BY id'), previous);
    assert.equal(fs.readFileSync(archive, 'utf8'), 'existing archive');
    fs.unlinkSync(archive);
    const result = archiveOldAuditEvents(db, actor, 3, archive);
    assert.deepEqual(result, { archived: previous.length - 2, remaining: 3, more: false });
    const [header, ...rows] = fs.readFileSync(archive, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(fs.statSync(archive).mode & 0o777, 0o600);
    assert.deepEqual(rows.map((row) => row.id), previous.slice(0, -2).map((row) => row.id));
    assert.equal(header.archived_through, rows.at(-1).id);
    assert.equal(changes(db, memberId, { cursor: 0 }).history_pruned_through, header.archived_through);
    assert.equal(changes(db, memberId, { cursor: header.archived_through }).history_pruned_through, undefined);
    assert.equal((await browser.json('/api/owner/log/latest')).history_pruned_through, header.archived_through);
    const { data } = readExport(buildExport(db, memberId).zip);
    assert.equal(data.member?.event_pruned_through, header.archived_through);
    assert.throws(() => db.exec('DELETE FROM event'), /append-only/);
    assert.throws(() => db.exec("UPDATE event SET summary = 'changed'"), /append-only/);
  } finally {
    await env.close();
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
    const routing = recordEvent(db, owner, 'task', 'task_fixture', 'task.created', 'Synthetic routing fact').id;
    for (let i = 0; i < 4; i++) recordEvent(db, owner, 'audit', null, 'audit.fixture', 'Older eligible fixture');
    const pending = recordEvent(db, owner, 'audit', null, 'audit.fixture', 'Pending signal fixture').id;
    const recent = recordEvent(db, owner, 'audit', null, 'audit.fixture', 'Newer than the pending signal').id;
    for (let i = 0; i < 4; i++) recordEvent(db, owner, 'audit', null, 'audit.fixture', 'Later eligible fixture');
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
