import { all, type DB } from '../db/db.ts';
import { ftsQuery, invalid } from '../domain/core.ts';
import { search } from '../domain/views.ts';

const kinds = ['task', 'document', 'role', 'agent'] as const;
type Kind = (typeof kinds)[number];
const pageSize = 12;
const maxQueryLength = 200;

function words(text: string): string[] {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
}

function searchAgents(db: DB, memberId: string, query: string, cursor?: string) {
  // Keep agent lookup owner-only without adding agents to the shared MCP search index.
  const tokens = words(query).slice(0, 12);
  const offset = cursor === undefined ? 0 : Number(cursor);
  if (!Number.isSafeInteger(offset) || offset < 0 || (cursor !== undefined && !/^\d+$/.test(cursor))) {
    throw invalid('Invalid search cursor.');
  }
  const candidates = all<{ id: string; name: string; slug: string }>(
    db, 'SELECT id, name, slug FROM agent WHERE member_id = ? AND archived_at IS NULL ORDER BY name COLLATE NOCASE, slug, id', memberId,
  );
  const hits = candidates.filter((a) => {
    const haystack = words(a.name + ' ' + a.slug);
    return tokens.every((token) => haystack.some((word) => word.startsWith(token)));
  });
  return {
    results: hits.slice(offset, offset + pageSize).map((a) => ({ type: 'agent', id: a.id, title: a.name, snippet: '@' + a.slug })),
    total: hits.length,
    total_exact: true,
    next_cursor: offset + pageSize < hits.length ? String(offset + pageSize) : null,
  };
}

export function ownerWorkspaceSearch(db: DB, memberId: string, input: { query?: string; type?: string; cursor?: string }) {
  const query = input.query?.trim() ?? '';
  if (query.length > maxQueryLength) throw invalid('Search queries must be at most 200 characters.');
  const type = input.type;
  if (type !== undefined && !(kinds as readonly string[]).includes(type)) throw invalid('Unknown search category.');
  if (input.cursor !== undefined && !type) throw invalid('Choose a category before paginating.');
  if (!query) return { groups: [] };
  if (!ftsQuery(query) || !words(query).length) throw invalid('Enter a word or number to search.');

  const selected = type ? [type as Kind] : kinds;
  return {
    groups: selected.map((kind) => {
      const page = kind === 'agent'
        ? searchAgents(db, memberId, query, input.cursor)
        : search(db, memberId, { query, types: [kind], cursor: input.cursor, limit: pageSize }, 'plain');
      return { type: kind, results: page.results, total: page.total, total_exact: page.total_exact, next_cursor: page.next_cursor };
    }),
  };
}
