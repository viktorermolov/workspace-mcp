/**
 * Words of a project's stage and versions (redesign spec 3.3–3.4, #441). Pure functions, so the list, the
 * project page and the unit tests share one rule.
 */

/** The stages in the order of the Stage filter and the Stage select (spec 3.3). */
export const STAGE_CHOICES = ['idea', 'in_development', 'on_staging', 'released', 'paused'] as const;
export type ProjectStage = (typeof STAGE_CHOICES)[number];

/** Who set the stage, as the server returns it (`stage_updated_by`). */
export interface StageSetter {
  kind: 'owner' | 'agent' | 'system';
  /** The agent's short name, when a named agent set it. */
  agent: string | null;
  /** The agent's display name; null when no agent has that short name any more. */
  name: string | null;
  /** The platform the agent works on, when known. */
  platform: string | null;
}

/**
 * The version line: "Live 1.2.0 · Staging 1.3.0" when the stage is On staging, otherwise
 * "Live 1.2.0 · Next 1.3.0". Parts that are not set are left out; empty when neither is set.
 */
export function versionLine(stage: string | null, live: string | null, next: string | null): string {
  const parts: string[] = [];
  if (live) parts.push(`Live ${live}`);
  if (next) parts.push(`${stage === 'on_staging' ? 'Staging' : 'Next'} ${next}`);
  return parts.join(' · ');
}

/** A version of a project in flight that has not been touched for this many days is flagged as possibly out of date (#555). */
export const VERSION_STALE_DAYS = 14;

/**
 * How many whole days the version of a project that is in flight has stood unchanged, when that is long enough
 * to flag (#555); null when it is recent, when the date was never recorded, when no version is set, or when the
 * project is only an idea or is paused.
 */
export function staleVersionDays(stage: string | null, live: string | null, next: string | null, at: string | null, now = Date.now()): number | null {
  if (!at || (!live && !next) || stage === 'idea' || stage === 'paused') return null;
  const days = Math.floor((now - Date.parse(at)) / 86_400_000);
  return days >= VERSION_STALE_DAYS ? days : null;
}

/**
 * Who set the stage, in words: "you", "Ada (Grok)", or for an agent that is no longer in the workspace its
 * short name. An agent known only by its platform is "an agent on Grok"; with nothing known, "an agent".
 */
export function stageSetterLabel(setter: StageSetter | null): string | null {
  if (!setter) return null;
  if (setter.kind === 'owner') return 'you';
  if (setter.kind === 'system') return 'the system';
  const name = setter.name ?? setter.agent;
  if (name) return setter.platform ? `${name} (${setter.platform})` : name;
  return setter.platform ? `an agent on ${setter.platform}` : 'an agent';
}

/** Progress as the spec defines it: done / (open + done), rounded; null when the project has no tasks. */
export function progressPercent(open: number, done: number): number | null {
  const total = open + done;
  return total > 0 ? Math.round((done / total) * 100) : null;
}

/** The message shown next to Next version and above Save when On staging has no version (spec 3.4). */
export const STAGING_VERSION_REQUIRED = 'Enter the version that is on staging.';

/** Null when the stage and next version can be saved, otherwise the message to show. */
export function stageError(stage: string, next: string): string | null {
  return stage === 'on_staging' && !next.trim() ? STAGING_VERSION_REQUIRED : null;
}

/** The server's refusal of On staging without a next version (`assertStagingVersion` in the domain). */
const STAGING_REFUSAL = /^next_version is required when stage is on_staging\b/;

/**
 * The field message for an error the server returned on save: only its refusal of On staging without a next
 * version becomes "Enter the version that is on staging."; any other error (null here) is shown as it is.
 */
export function serverStageError(message: string | null): string | null {
  return message && STAGING_REFUSAL.test(message) ? STAGING_VERSION_REQUIRED : null;
}
