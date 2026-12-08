/**
 * Pure helpers for the Platforms screen: the agent form and a platform's role list.
 * Kept free of Preact so unit tests can load them.
 */

/**
 * The short name the server makes from an agent's name when none is given (`slugify` + the 55-character
 * base of `freeSlug` in src/domain). Empty when the name has nothing to build on (no Latin letters or digits).
 */
export function agentSlugFromName(name: string): string {
  const s = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return s.slice(0, 55);
}

export type SlugClash<A> = { kind: 'archived'; slug: string; agent: A } | { kind: 'removed'; slug: string } | null;

/**
 * Whether the short name a new agent would get belongs to an archived agent (restore that one instead)
 * or to a deleted agent whose history is recorded under it (the owner may give it back, #453).
 */
export function newAgentSlugClash<A extends { slug: string; archived: boolean }>(
  name: string,
  typedSlug: string,
  agents: A[],
  removedSlugs: string[],
): SlugClash<A> {
  const slug = typedSlug.trim() || agentSlugFromName(name);
  if (!slug) return null;
  const archived = agents.find((a) => a.slug === slug && a.archived);
  if (archived) return { kind: 'archived', slug, agent: archived };
  if (removedSlugs.includes(slug) && !agents.some((a) => a.slug === slug)) return { kind: 'removed', slug };
  return null;
}

/** Roles ticked or unticked in a platform's list since it was last saved (#452). */
export function roleListChanges(saved: Iterable<string>, selected: Iterable<string>): { added: string[]; removed: string[] } {
  const before = new Set(saved);
  const after = new Set(selected);
  return {
    added: [...after].filter((id) => !before.has(id)),
    removed: [...before].filter((id) => !after.has(id)),
  };
}
