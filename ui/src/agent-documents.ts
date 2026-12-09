import type { Actor } from './sync-line.ts';

/** Document shape returned on the agent detail payload (#385). */
export interface AgentDocumentItem {
  id: string;
  title: string;
  kind: string;
  body: string;
  version: number;
  archived: boolean;
  updated_at: string;
  /** The sync line (#443): when an agent last saved or confirmed this copy, and whether that is too long ago. */
  synced_at?: string | null;
  synced_by?: Actor | null;
  sync_stale?: boolean;
  attached_to:
    | { type: 'workspace' }
    | { type: 'role' | 'project'; id: string; slug: string; name: string };
}

export type AgentDocumentGroup =
  | { key: string; kind: 'workspace'; docs: AgentDocumentItem[] }
  | { key: string; kind: 'role' | 'project'; id: string; slug: string; name: string; docs: AgentDocumentItem[] };

/** Groups documents by attachment scope for the agent detail accordion list. */
export function groupAgentDocuments(docs: AgentDocumentItem[]): AgentDocumentGroup[] {
  const workspace: AgentDocumentItem[] = [];
  const roles = new Map<string, { key: string; kind: 'role'; id: string; slug: string; name: string; docs: AgentDocumentItem[] }>();
  const projects = new Map<string, { key: string; kind: 'project'; id: string; slug: string; name: string; docs: AgentDocumentItem[] }>();
  for (const d of docs) {
    if (d.attached_to.type === 'workspace') {
      workspace.push(d);
      continue;
    }
    if (d.attached_to.type === 'role') {
      const key = `role:${d.attached_to.id}`;
      let group = roles.get(key);
      if (!group) {
        group = { key, kind: 'role', id: d.attached_to.id, slug: d.attached_to.slug, name: d.attached_to.name, docs: [] };
        roles.set(key, group);
      }
      group.docs.push(d);
      continue;
    }
    const key = `project:${d.attached_to.id}`;
    let group = projects.get(key);
    if (!group) {
      group = { key, kind: 'project', id: d.attached_to.id, slug: d.attached_to.slug, name: d.attached_to.name, docs: [] };
      projects.set(key, group);
    }
    group.docs.push(d);
  }
  const out: AgentDocumentGroup[] = [];
  if (workspace.length) out.push({ key: 'workspace', kind: 'workspace', docs: workspace });
  out.push(...[...roles.values()].sort((a, b) => a.name.localeCompare(b.name) || a.slug.localeCompare(b.slug)));
  out.push(...[...projects.values()].sort((a, b) => a.name.localeCompare(b.name) || a.slug.localeCompare(b.slug)));
  return out;
}
