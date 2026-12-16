/**
 * Words and checks of Settings › Agents and Settings › Stuck tasks (decision 0014), kept apart from the screens
 * so they can be unit-tested.
 */

/** The longest agent description the server takes. */
export const AGENT_DESCRIPTION_MAX = 1000;

/** The stuck-task thresholds the server takes: whole hours and days. */
export const UNCLAIMED_HOURS_MAX = 720;
export const UNTOUCHED_DAYS_MAX = 90;

/** Agents grouped by the platform they run on, platforms by name; agents with no platform come last. */
export function agentsByPlatform<T extends { name: string; slug: string; platform: { name: string } | null }>(
  agents: T[],
): { platform: string | null; agents: T[] }[] {
  const groups = new Map<string, T[]>();
  for (const a of agents) {
    const key = a.platform?.name ?? '';
    groups.set(key, [...(groups.get(key) ?? []), a]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b)))
    .map(([key, list]) => ({ platform: key || null, agents: list.sort((x, y) => x.name.localeCompare(y.name) || x.slug.localeCompare(y.slug)) }));
}

/** The problem with a description in words, or null when the server will take it. */
export function descriptionError(description: string): string | null {
  return description.length > AGENT_DESCRIPTION_MAX ? `At most ${AGENT_DESCRIPTION_MAX} characters.` : null;
}

/** What ticking or clearing the orchestrator box did, said after the change was saved. */
export function orchestratorResult(name: string, on: boolean): string {
  return on ? `${name} is now the orchestrator.` : `${name} is no longer the orchestrator. No agent is the orchestrator now.`;
}

/** Checks one stuck-task threshold: a whole number from 1 to `max`. Returns the problem in words, or null. */
export function thresholdError(value: string, max: number): string | null {
  const v = value.trim();
  if (!/^\d+$/.test(v)) return `Enter a whole number from 1 to ${max}.`;
  const n = Number(v);
  if (n < 1 || n > max) return `Enter a whole number from 1 to ${max}.`;
  return null;
}
