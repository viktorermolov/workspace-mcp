import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildHubRows,
  hubFilterHref,
  parseHubFilter,
  roleTitleFromSearch,
  type HubDocument,
  type HubRole,
  type HubRulesSet,
} from '../ui/src/documents-hub.ts';

const docs: HubDocument[] = [
  { id: 'doc_b', title: 'Beta note', updated_at: '2026-12-02T12:00:00.000Z' },
  { id: 'doc_a', title: 'Alpha note', updated_at: '2026-12-01T12:00:00.000Z' },
];

const rules: HubRulesSet[] = [
  {
    id: 'rul_default',
    slug: 'working-rules',
    title: 'Working rules',
    project: null,
    project_archived: false,
    is_default: true,
    version: 3,
    updated_at: '2026-12-02T10:00:00.000Z',
  },
  {
    id: 'rul_proj',
    slug: 'atlas-rules',
    title: 'Atlas rules',
    project: 'atlas',
    project_archived: true,
    is_default: false,
    version: 1,
    updated_at: '2026-12-03T09:00:00.000Z',
  },
];

const roles: HubRole[] = [
  { slug: 'builder', name: 'Builder', updated_at: '2026-12-02T08:00:00.000Z' },
];

describe('documents hub filters (#357)', () => {
  it('parses filter query values and builds hub hrefs', () => {
    assert.equal(parseHubFilter(null), 'all');
    assert.equal(parseHubFilter('strategy'), 'all');
    assert.equal(parseHubFilter('documents'), 'documents');
    assert.equal(hubFilterHref('all', false), '/documents');
    assert.equal(hubFilterHref('rules', true), '/documents?filter=rules&archived=1');
  });

  it('parses role search titles', () => {
    assert.deepEqual(roleTitleFromSearch('Builder (builder)'), { name: 'Builder', slug: 'builder' });
    assert.deepEqual(roleTitleFromSearch('Plain'), { name: 'Plain', slug: null });
  });

  it('All mixes documents and rules by updated time, newest first, and skips project-archived rules by default', () => {
    const rows = buildHubRows({ filter: 'all', includeArchived: false, documents: docs, rules, roles });
    assert.deepEqual(rows.map((r) => r.key), ['document:doc_b', 'rules:rul_default', 'document:doc_a']);
    assert.equal(rows.every((r) => r.kind !== 'instruction'), true);
  });

  it('All can include project-archived rules when include archived is on', () => {
    const rows = buildHubRows({ filter: 'all', includeArchived: true, documents: docs, rules, roles });
    assert.equal(rows[0]?.key, 'rules:rul_proj');
  });

  it('Documents / Rules / Instructions filters map to the matching sources only', () => {
    assert.deepEqual(
      buildHubRows({ filter: 'documents', includeArchived: false, documents: docs, rules, roles }).map((r) => r.kind),
      ['document', 'document'],
    );
    assert.deepEqual(
      buildHubRows({ filter: 'rules', includeArchived: true, documents: docs, rules, roles }).map((r) => r.href),
      ['/read/rules', '/read/rules/rul_proj'],
    );
    assert.deepEqual(
      buildHubRows({ filter: 'instructions', includeArchived: false, documents: docs, rules, roles }).map((r) => r.href),
      ['/read/role/builder'],
    );
  });
});
