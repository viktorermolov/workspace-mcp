import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  actorName,
  attachedLabel,
  documentsEmpty,
  documentsFilterCount,
  documentsHref,
  documentsRowHref,
  documentsRowType,
  parseDocumentsFilter,
  staleWarning,
  SYNC_STALE_DAYS,
  syncState,
} from '../ui/src/sync-line.ts';
import { DOCUMENT_SYNC_STALE_DAYS } from '../src/domain/entities.ts';

const DAY = 86_400_000;
const ada = { kind: 'agent', agent: 'ada', name: 'Ada', platform: 'Grok' };

describe('sync line (#443)', () => {
  it('uses the same threshold as the server', () => {
    assert.equal(SYNC_STALE_DAYS, DOCUMENT_SYNC_STALE_DAYS);
  });

  it('words a fresh sync, a stale one and a copy no agent has synced', () => {
    const now = Date.parse('2026-12-09T12:00:00.000Z');
    const two = new Date(now - 2 * DAY).toISOString();
    assert.deepEqual(syncState({ synced_at: two, synced_by: ada, sync_stale: false }, now), { kind: 'synced', who: 'Ada · Grok', at: two });
    const old = new Date(now - 21 * DAY).toISOString();
    assert.deepEqual(syncState({ synced_at: old, synced_by: ada, sync_stale: true }, now), { kind: 'stale', days: 21, who: 'Ada · Grok', at: old });
    // The server decides staleness; a clock a little behind it still says at least the threshold.
    assert.equal((syncState({ synced_at: new Date(now - 13 * DAY).toISOString(), synced_by: ada, sync_stale: true }, now) as { days: number }).days, 14);
    assert.deepEqual(syncState({ synced_at: null, synced_by: null, sync_stale: false }, now), { kind: 'never' });
    assert.equal(staleWarning(21), 'Not synced for 21 days');
    assert.equal(staleWarning(1), 'Not synced for 1 day');
  });

  it('names who did it as everywhere else', () => {
    assert.equal(actorName(ada), 'Ada · Grok');
    assert.equal(actorName({ kind: 'owner', agent: null, name: null, platform: null }), 'you');
    assert.equal(actorName({ kind: 'owner', agent: null, name: null, platform: null }, { start: true }), 'You');
    assert.equal(actorName({ kind: 'system', agent: null, name: null, platform: null }), 'the system');
    assert.equal(actorName({ kind: 'agent', agent: null, name: null, platform: 'Grok' }), 'an agent · Grok');
    assert.equal(actorName(null), null);
  });
});

describe('Documents page helpers (#443)', () => {
  it('reads and writes the filters in the address, ignoring unknown types', () => {
    const f = parseDocumentsFilter(new URLSearchParams('type=instructions&project=atlas&archived=1'));
    assert.deepEqual(f, { type: 'instructions', project: 'atlas', archived: true });
    assert.equal(documentsHref(f), '/documents?type=instructions&project=atlas&archived=1');
    assert.equal(documentsFilterCount(f), 3);
    const none = parseDocumentsFilter(new URLSearchParams('type=strategy'));
    assert.deepEqual(none, { type: 'all', project: '', archived: false });
    assert.equal(documentsHref(none), '/documents');
    assert.equal(documentsFilterCount(none), 0);
  });

  it('says what each row is, what it is attached to, and where it opens', () => {
    assert.equal(attachedLabel({ type: 'workspace' }), 'Workspace');
    assert.equal(attachedLabel({ type: 'project', slug: 'acme', name: 'Acme' }), 'Project: Acme');
    assert.equal(attachedLabel({ type: 'role', slug: 'cos', name: 'Chief of Staff' }), 'Role: Chief of Staff');
    assert.equal(documentsRowHref({ type: 'rules', id: 'rul_1', slug: 'working-rules', is_default: true }), '/rules');
    assert.equal(documentsRowHref({ type: 'rules', id: 'rul_2', slug: 'atlas', is_default: false }), '/rules/rul_2');
    assert.equal(documentsRowHref({ type: 'instruction', id: 'rol_1', slug: 'writer', is_default: false }), '/roles/writer');
    assert.equal(documentsRowHref({ type: 'document', id: 'doc_1', slug: null, is_default: false }), '/documents/doc_1');
    assert.equal(documentsRowType({ type: 'rules', kind: null, is_default: true }), 'Working rules');
    assert.equal(documentsRowType({ type: 'rules', kind: null, is_default: false }), 'Rules set');
    assert.equal(documentsRowType({ type: 'instruction', kind: null, is_default: false }), 'Role instruction');
    assert.equal(documentsRowType({ type: 'document', kind: 'guide', is_default: false }), 'Document · guide');
  });

  it('says there are no documents yet when no document is listed, and a filter message when filters hide everything', () => {
    const spec = 'No documents yet. Agents add them with save_document, or use New document.';
    const none = 'Nothing matches these filters.';
    const f = (q: string) => parseDocumentsFilter(new URLSearchParams(q));
    const rules = { type: 'rules' as const };
    const instruction = { type: 'instruction' as const };
    const doc = { type: 'document' as const };
    // A new workspace lists only its working rules, which exist before anything is written.
    assert.equal(documentsEmpty(f(''), [rules]), spec);
    assert.equal(documentsEmpty(f(''), [rules, instruction]), spec);
    assert.equal(documentsEmpty(f(''), []), spec);
    assert.equal(documentsEmpty(f('type=documents'), []), spec);
    // Any listed document: no empty text.
    assert.equal(documentsEmpty(f(''), [rules, doc]), null);
    assert.equal(documentsEmpty(f('type=documents'), [doc]), null);
    assert.equal(documentsEmpty(f('archived=1'), [doc]), null);
    // Other filters: rows need no sentence, an empty list says the filters hide everything.
    assert.equal(documentsEmpty(f('type=rules'), [rules]), null);
    assert.equal(documentsEmpty(f('type=rules&project=atlas'), []), none);
    assert.equal(documentsEmpty(f('type=instructions'), []), none);
    assert.equal(documentsEmpty(f('type=documents&project=atlas'), []), none);
    assert.equal(documentsEmpty(f('type=documents&archived=1'), []), none);
    assert.equal(documentsEmpty(f('project=atlas'), [rules]), null);
    assert.equal(documentsEmpty(f('archived=1'), [rules]), null);
  });
});
