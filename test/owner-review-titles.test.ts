import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createReviewComment } from '../src/domain/reviews.ts';
import { saveDocument, saveRole } from '../src/domain/entities.ts';
import { registerOwner, startService } from './helpers/harness.ts';

test('owner review lists include real target titles and keep keyed single-review links', async (t) => {
  const env = await startService({ adminChannel: false });
  t.after(() => env.close());
  const { browser } = await registerOwner(env);
  const { member_id: memberId } = await browser.json<{ member_id: string }>('/api/owner/me');
  const actor = { kind: 'owner' as const, memberId };
  const db = env.svc.db;
  const role = saveRole(db, actor, { name: 'Release writer', instruction: 'Check changes.' });
  const doc = saveDocument(db, actor, { title: 'Verification notes', body: 'Read summary.' });
  const r = createReviewComment(db, actor, { target_type: 'role', target_id: role.id, field: 'instruction', body: 'First reply.' });
  const same = createReviewComment(db, actor, { target_type: 'role', target_id: role.id, field: 'instruction', body: 'Second reply.' });
  const d = createReviewComment(db, actor, { target_type: 'document', target_id: doc.id, field: 'body', body: 'Document review.' });
  const list = await browser.json<{ comments: { id: string; target_title?: string }[] }>('/api/owner/reviews?status=all');
  const byId = new Map(list.comments.map((c) => [c.id, c.target_title]));
  assert.equal(byId.get(r.id), 'Release writer');
  assert.equal(byId.get(same.id), 'Release writer');
  assert.equal(byId.get(d.id), 'Verification notes');
  assert.equal((await browser.json<{ target_title: string }>('/api/owner/reviews/' + d.id)).target_title, 'Verification notes');
  const scope = await browser.json<{ comments: { id: string; target_title?: string }[] }>('/api/owner/reviews?target_type=document&target_id=' + doc.id);
  assert.equal(scope.comments.length, 1);
  assert.equal(scope.comments[0]?.id, d.id);
  assert.equal(scope.comments[0]?.target_title, undefined);
});
