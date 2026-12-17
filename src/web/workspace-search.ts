import { all, get, type DB } from '../db/db.ts';
import { ftsQuery, invalid } from '../domain/core.ts';
import { search, type SearchPart } from '../domain/views.ts';
import { personalProjectIds } from './personal.ts';

// The result groups in the order the Search page shows them (redesign spec 3.14, #290).
// Routines are not shown in the dashboard (0014), so the owner's Search has no Routines group; MCP `search` still finds them.
const kinds = ['task', 'project', 'document', 'role', 'agent'] as const;
type Kind = (typeof kinds)[number];
const pageSize = 12;
const maxQueryLength = 200;

const normalize = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

function words(text: string): string[] {
  return normalize(text).match(/[\p{L}\p{N}_]+/gu) ?? [];
}

function matchWords(text: string, tokens: string[]): SearchPart[] {
  return text.split(/([\p{L}\p{M}\p{N}_]+)/gu).map((part, index) => ({
    text: part,
    match: index % 2 === 1 && tokens.some((token) => normalize(part).startsWith(token)),
  })).filter((part) => part.text.length > 0);
}

function searchAgents(db: DB, memberId: string, tokens: string[], includeArchived: boolean, cursor?: string) {
  // Keep agent lookup owner-only without adding agents to the shared MCP search index.
  const offset = cursor === undefined ? 0 : Number(cursor);
  if (!Number.isSafeInteger(offset) || offset < 0 || (cursor !== undefined && !/^\d+$/.test(cursor))) {
    throw invalid('Invalid search cursor.');
  }
  const candidates = all<{ id: string; name: string; slug: string; archived_at: string | null }>(
    db, 'SELECT id, name, slug, archived_at FROM agent WHERE member_id = ? AND (? OR archived_at IS NULL) ORDER BY name COLLATE NOCASE, slug, id',
    memberId, includeArchived ? 1 : 0,
  );
  // A former short name still finds its agent (#457): the log and the versions keep showing the old name.
  const former = new Map<string, string[]>();
  for (const r of all<{ agent_id: string; slug: string }>(db, 'SELECT agent_id, slug FROM agent_slug_alias WHERE member_id = ? ORDER BY renamed_at, slug', memberId)) {
    former.set(r.agent_id, [...(former.get(r.agent_id) ?? []), r.slug]);
  }
  const matches = (haystack: string[], tokens: string[]) => tokens.every((token) => haystack.some((word) => word.startsWith(token)));
  const hits = candidates.filter((a) => matches(words(a.name + ' ' + a.slug + ' ' + (former.get(a.id) ?? []).join(' ')), tokens));
  // The row names a former short name only when the current name and short name alone would not have matched.
  const snippet = (a: { id: string; name: string; slug: string }) => {
    if (matches(words(a.name + ' ' + a.slug), tokens)) return '@' + a.slug;
    const old = (former.get(a.id) ?? []).filter((s) => matches(words(s), tokens));
    return old.length ? `@${a.slug} (formerly ${old.map((s) => '@' + s).join(', ')})` : '@' + a.slug;
  };
  return {
    results: hits.slice(offset, offset + pageSize).map((a) => ({ type: 'agent', id: a.id, title: a.name, archived: a.archived_at !== null, snippet: snippet(a), snippet_parts: matchWords(snippet(a), tokens) })),
    total: hits.length,
    total_exact: true,
    next_cursor: offset + pageSize < hits.length ? String(offset + pageSize) : null,
  };
}

/**
 * True when a hit belongs to a personal project (#442): a personal project itself, or a task or document of one. Its row carries a "Personal" tag; search still finds it (Personal scope rule).
 */
function inPersonalProject(db: DB, personal: Set<string>, type: string, id: string): boolean {
  if (!personal.size) return false;
  if (type === 'project') return personal.has(id);
  const table = type === 'task' ? 'task' : type === 'document' ? 'document' : null;
  if (!table) return false;
  const row = table === 'document'
    ? get<{ project_id: string | null }>(db, "SELECT CASE WHEN scope_type = 'project' THEN scope_id END AS project_id FROM document WHERE id = ?", id)
    : get<{ project_id: string | null }>(db, `SELECT project_id FROM ${table} WHERE id = ?`, id);
  return !!row?.project_id && personal.has(row.project_id);
}

export function ownerWorkspaceSearch(db: DB, memberId: string, input: { query?: string; type?: string; cursor?: string; includeArchived?: boolean }) {
  const query = input.query?.trim() ?? '';
  if (query.length > maxQueryLength) throw invalid('Search queries must be at most 200 characters.');
  // Routines left the dashboard (decision 0014): an older address with type=routine searches every category.
  const type = input.type === 'routine' && input.cursor === undefined ? undefined : input.type;
  if (type !== undefined && !(kinds as readonly string[]).includes(type)) throw invalid('Unknown search category.');
  if (input.cursor !== undefined && !type) throw invalid('Choose a category before paginating.');
  if (!query) return { groups: [] };
  if (!ftsQuery(query) || !words(query).length) throw invalid('Enter a word or number to search.');

  const tokens = words(query).slice(0, 12);
  const selected = type ? [type as Kind] : kinds;
  const personal = personalProjectIds(db, memberId);
  return {
    groups: selected.map((kind) => {
      const page = kind === 'agent'
        ? searchAgents(db, memberId, tokens, !!input.includeArchived, input.cursor)
        : search(db, memberId, { query, types: [kind], include_archived: input.includeArchived, cursor: input.cursor, limit: pageSize }, undefined, 'parts');
      return { type: kind, results: page.results.map((hit) => ({ ...hit, title_parts: matchWords(hit.title, tokens), personal: inPersonalProject(db, personal, kind, hit.id) })), total: page.total, total_exact: page.total_exact, next_cursor: page.next_cursor };
    }),
  };
}
