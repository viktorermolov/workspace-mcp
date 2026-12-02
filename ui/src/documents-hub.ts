/**
 * Documents & rules hub (#357) filter mapping (PM 02.12):
 * - All → documents (`/search?type=document`) + rules sets (`/entity/rules`), sorted by updated_at desc
 * - Documents → `/search?type=document` (optional `&archived=1`)
 * - Rules → `/entity/rules` sets (hide project-archived sets unless include archived)
 * - Instructions → `/choices` roles (non-archived); with include archived, `/search?type=role&archived=1`
 * Strategy was dropped: document `kind` is free-text and not on the search row.
 */

export type HubFilter = 'all' | 'documents' | 'rules' | 'instructions';

export const HUB_FILTERS: { id: HubFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'documents', label: 'Documents' },
  { id: 'rules', label: 'Rules' },
  { id: 'instructions', label: 'Instructions' },
];

export type HubKind = 'document' | 'rules' | 'instruction';

export interface HubDocument {
  id: string;
  title: string;
  updated_at: string;
}

export interface HubRulesSet {
  id: string;
  slug: string;
  title: string;
  project: string | null;
  project_archived: boolean;
  is_default: boolean;
  version: number;
  updated_at: string;
}

export interface HubRole {
  id?: string;
  slug: string;
  name: string;
  updated_at?: string;
}

export interface HubRow {
  key: string;
  kind: HubKind;
  title: string;
  href: string;
  updated_at: string | null;
  /** Meta already present on the list row (no N+1). */
  version?: number;
}

export function parseHubFilter(raw: string | null): HubFilter {
  if (raw === 'documents' || raw === 'rules' || raw === 'instructions') return raw;
  return 'all';
}

export function hubFilterHref(filter: HubFilter, archived: boolean): string {
  const q = new URLSearchParams();
  if (filter !== 'all') q.set('filter', filter);
  if (archived) q.set('archived', '1');
  const s = q.toString();
  return s ? `/documents?${s}` : '/documents';
}

/** Role search titles are `Name (slug)`; strip the slug when present. */
export function roleTitleFromSearch(title: string): { name: string; slug: string | null } {
  const m = /^(.*) \(([^)]+)\)$/.exec(title);
  if (!m) return { name: title, slug: null };
  return { name: m[1]!, slug: m[2]! };
}

export function buildHubRows(input: {
  filter: HubFilter;
  includeArchived: boolean;
  documents: HubDocument[];
  rules: HubRulesSet[];
  roles: HubRole[];
}): HubRow[] {
  const docs: HubRow[] = input.documents.map((d) => ({
    key: `document:${d.id}`,
    kind: 'document',
    title: d.title,
    href: `/documents/${encodeURIComponent(d.id)}`,
    updated_at: d.updated_at,
  }));

  const rules: HubRow[] = input.rules
    .filter((s) => input.includeArchived || !s.project_archived)
    .map((s) => ({
      key: `rules:${s.id || s.slug}`,
      kind: 'rules',
      title: s.title,
      href: s.is_default ? '/read/rules' : `/read/rules/${encodeURIComponent(s.id)}`,
      updated_at: s.updated_at,
      version: s.version > 0 ? s.version : undefined,
    }));

  const instructions: HubRow[] = input.roles.map((r) => ({
    key: `instruction:${r.slug}`,
    kind: 'instruction',
    title: r.name,
    href: `/read/role/${encodeURIComponent(r.slug)}`,
    updated_at: r.updated_at ?? null,
  }));

  if (input.filter === 'documents') return docs;
  if (input.filter === 'rules') return rules;
  if (input.filter === 'instructions') return instructions;

  // All: mixed documents and rules only, newest first (PM #2).
  return [...docs, ...rules].sort((a, b) => (b.updated_at ?? '').localeCompare(a.updated_at ?? ''));
}
