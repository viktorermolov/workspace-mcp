import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { bodyPage } from '../src/domain/views.ts';
import { call, connectAgent, registerOwner, startService, ToolError, type Browser, type TestEnv } from './helpers/harness.ts';

type Client = Awaited<ReturnType<typeof connectAgent>>['client'];

describe('bodyPage (#534)', () => {
  it('pages a long text without gaps and ends with a null offset', () => {
    const text = 'abcdefghij'.repeat(10);
    let offset = 0;
    let out = '';
    for (let i = 0; i < 20 && offset !== null; i++) {
      const p = bodyPage(text, offset, 30);
      assert.equal(p.body_total_chars, 100);
      assert.equal(p.body_offset, offset);
      out += p.body;
      offset = p.body_next_offset as number;
    }
    assert.equal(out, text);
    assert.equal(bodyPage(text, 90, 30).body_next_offset, null);
    assert.equal(bodyPage(text, 500, 30).body, '');
  });

  it('never splits a surrogate pair', () => {
    const text = 'a😀b😀c';
    const first = bodyPage(text, 0, 2);
    assert.equal(first.body, 'a');
    assert.equal(first.body_next_offset, 1);
    const mid = bodyPage(text, 2, 3);
    assert.equal(mid.body_offset, 1);
    assert.equal(mid.body, '😀b');
  });

  it('always moves forward, even with one character per page on emoji', () => {
    const text = '😀x😀';
    let offset: number | null = 0;
    let out = '';
    for (let i = 0; i < 10 && offset !== null; i++) {
      const p = bodyPage(text, offset, 1);
      assert.ok(p.body.length > 0);
      out += p.body;
      offset = p.body_next_offset;
    }
    assert.equal(offset, null);
    assert.equal(out, text);
  });

  it('rejects bad arguments', () => {
    assert.throws(() => bodyPage('x', -1), /offset/);
    assert.throws(() => bodyPage('x', 0, 0), /max_chars/);
    assert.throws(() => bodyPage('x', 0, 100_001), /max_chars/);
  });
});

describe('paged document reads and archive note (#534)', () => {
  let env: TestEnv;
  let owner: Browser;
  let agent: Client;

  before(async () => {
    env = await startService();
    owner = (await registerOwner(env)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Writer', slug: 'writer', instruction: 'Write things.' } });
    agent = (await connectAgent(env, owner, 'Grok')).client;
    const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const grok = connections.find((c) => c.name === 'Grok')!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(grok)}/roles`, { json: { roles: ['writer'], confirm: true } });
    await call(agent, 'start', { role: 'writer' });
  });

  after(async () => {
    await agent.close();
    await env.close();
  });

  it('a document over 20 KB reads in full through pages, and the plain read is unchanged', async () => {
    const body = Array.from({ length: 3000 }, (_, i) => `line ${i} of the long document`).join('\n');
    assert.ok(body.length > 60_000);
    const d = await call<{ id: string }>(agent, 'save_document', { title: 'Long', body, claimed_role: 'writer', attach_to: { type: 'role', id: 'writer' } });
    const whole = await call<{ body: string; body_total_chars?: number }>(agent, 'get', { type: 'document', id: d.id });
    assert.equal(whole.body, body);
    assert.equal(whole.body_total_chars, undefined);

    let offset: number | null = 0;
    let out = '';
    let pages = 0;
    while (offset !== null) {
      const p: { body: string; body_total_chars: number; body_offset: number; body_next_offset: number | null } =
        await call(agent, 'get', { type: 'document', id: d.id, offset, max_chars: 20_000 });
      assert.equal(p.body_total_chars, body.length);
      assert.ok(p.body.length <= 20_000);
      out += p.body;
      offset = p.body_next_offset;
      pages++;
    }
    assert.equal(out, body);
    assert.ok(pages >= 3);
    const dflt = await call<{ body: string }>(agent, 'get', { type: 'document', id: d.id, offset: 0 });
    assert.equal(dflt.body.length, 20_000);
  });

  it('offset and max_chars are refused for other types', async () => {
    await assert.rejects(call(agent, 'get', { type: 'role', id: 'writer', offset: 0 }), ToolError);
  });

  it('archive keeps the note in the log, and restore can carry one too', async () => {
    const d = await call<{ id: string }>(agent, 'save_document', { title: 'Old plan', body: 'x', claimed_role: 'writer', attach_to: { type: 'role', id: 'writer' } });
    await call(agent, 'archive', { type: 'document', id: d.id, note: 'Superseded by the 2027 plan', claimed_role: 'writer' });
    await call(agent, 'archive', { type: 'document', id: d.id, restore: true, note: 'Still needed', claimed_role: 'writer' });
    const log = await owner.json<{ events: { action: string; summary: string; data?: { note?: string } }[] }>(`/api/owner/log?entity_type=document&entity_id=${d.id}`);
    const archived = log.events.find((e) => e.action === 'document.archived')!;
    assert.match(archived.summary, /archived: Superseded by the 2027 plan/);
    assert.match(log.events.find((e) => e.action === 'document.restored')!.summary, /restored: Still needed/);
    await assert.rejects(call(agent, 'archive', { type: 'document', id: d.id, note: 'x'.repeat(2001), claimed_role: 'writer' }), ToolError);
  });
});
