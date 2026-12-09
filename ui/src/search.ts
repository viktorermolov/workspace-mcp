/**
 * Words and addresses of the Search page (redesign spec 3.14, #290), kept apart from the screen so they can be
 * unit-tested: the result groups in the spec's order, the page address, the copy for an empty query and for no
 * results, a group's count and the tags of a result.
 */

/** The result groups in the order the page shows them: Tasks, Projects, Documents, Roles, Agents, Routines. */
export const SEARCH_CATEGORIES = [
  { type: 'task', label: 'Tasks', route: '/tasks/' },
  { type: 'project', label: 'Projects', route: '/projects/' },
  { type: 'document', label: 'Documents', route: '/documents/' },
  { type: 'role', label: 'Roles', route: '/roles/' },
  { type: 'agent', label: 'Agents', route: '/agents/' },
  { type: 'routine', label: 'Routines', route: '/routines/' },
] as const;

export type SearchCategory = (typeof SEARCH_CATEGORIES)[number]['type'];

export function searchCategory(type: string) {
  return SEARCH_CATEGORIES.find((category) => category.type === type);
}

/** The page address; the API takes the same parameters under `/api/owner/workspace-search`. */
export function searchUrl(query: string, type = '', archived = false, cursor?: string): string {
  const params = new URLSearchParams();
  if (query) params.set('q', query);
  if (type) params.set('type', type);
  if (archived) params.set('archived', '1');
  if (cursor) params.set('cursor', cursor);
  return '/search' + (params.size ? '?' + params : '');
}

export const SEARCH_PLACEHOLDER = 'Search tasks, projects, documents…';
export const SEARCH_ARCHIVED_LABEL = 'Show archived';
export const SEARCH_EMPTY_QUERY = 'Type to search.';

/** "Nothing matches “{q}”." */
export function searchNoResults(query: string): string {
  return `Nothing matches “${query}”.`;
}

/** A group's count: the exact total, or "12+" when the search stopped early and the total is a lower bound. */
export function searchGroupCount(total: number, exact: boolean): string {
  return exact ? String(total) : `${total}+`;
}

/** The tags of a result, in the order they are shown: "Personal" (spec 3 conventions), then "Archived". */
export function searchTags(hit: { personal?: boolean; archived?: boolean }): ('Personal' | 'Archived')[] {
  const tags: ('Personal' | 'Archived')[] = [];
  if (hit.personal) tags.push('Personal');
  if (hit.archived) tags.push('Archived');
  return tags;
}
