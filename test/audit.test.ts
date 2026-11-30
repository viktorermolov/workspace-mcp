import assert from 'node:assert/strict';
import { it } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { archiveOldAuditEvents } from '../src/backup/audit-retention.ts';
import { buildExport, readExport } from '../src/backup/export.ts';
import { changes } from '../src/domain/views.ts';
import { recordEvent } from '../src/domain/core.ts';
import { all, tx } from '../src/db/db.ts';
import { call, connectAgent, registerOwner, signIn, startService } from './helpers/harness.ts';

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
