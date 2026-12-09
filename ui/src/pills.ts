/**
 * Words, tones and icons of the shared status pills (redesign spec 4.4, #447). A state is always shown as a
 * dot or icon plus its word, never by colour alone. Tones name the colour tokens in `styles.css`.
 */

export type PillTone = 'neutral' | 'accent' | 'review' | 'warn' | 'danger' | 'ok';
export type PillIcon = 'dot' | 'play' | 'pause' | 'alert' | 'check' | 'archived';

export interface PillStyle {
  word: string;
  tone: PillTone;
  icon: PillIcon;
  /** An outline pill instead of a filled one (Paused). */
  outline?: boolean;
}

/** Task status → pill. In progress uses the accent ink, In review its own violet, Blocked danger. */
export const TASK_STATUS: Record<string, PillStyle> = {
  open: { word: 'Open', tone: 'neutral', icon: 'dot' },
  in_progress: { word: 'In progress', tone: 'accent', icon: 'play' },
  in_review: { word: 'In review', tone: 'review', icon: 'dot' },
  blocked: { word: 'Blocked', tone: 'danger', icon: 'alert' },
  done: { word: 'Done', tone: 'ok', icon: 'check' },
  cancelled: { word: 'Cancelled', tone: 'neutral', icon: 'archived' },
};

/** Project stage → pill. The stage itself is stored from slice 7; until then nothing passes one. */
export const PROJECT_STAGE: Record<string, PillStyle> = {
  idea: { word: 'Idea', tone: 'neutral', icon: 'dot' },
  in_development: { word: 'In development', tone: 'accent', icon: 'play' },
  on_staging: { word: 'On staging', tone: 'warn', icon: 'dot' },
  released: { word: 'Released', tone: 'ok', icon: 'check' },
  paused: { word: 'Paused', tone: 'neutral', icon: 'pause', outline: true },
};

const words = (value: string) => {
  const text = value.replace(/_/g, ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
};

/** The pill for a task status; an unknown status keeps its own words in a neutral pill. */
export function taskStatusPill(status: string): PillStyle {
  return TASK_STATUS[status] ?? { word: words(status), tone: 'neutral', icon: 'dot' };
}

/** A task status's word, the same everywhere it is shown: "Open", "In progress", "In review" and so on. */
export const taskStatusWord = (status: string) => taskStatusPill(status).word;

/** The pill for a project stage; an unknown stage keeps its own words in a neutral pill. */
export function stagePill(stage: string): PillStyle {
  return PROJECT_STAGE[stage] ?? { word: words(stage), tone: 'neutral', icon: 'dot' };
}

/**
 * How many filters differ from their defaults: the number in the phone's "Filters (n)" button. A filter
 * left out of `defaults` counts when it is set at all (not empty, not false).
 */
export function activeFilterCount(values: Record<string, string | boolean | undefined>, defaults: Record<string, string | boolean> = {}): number {
  let n = 0;
  for (const [key, value] of Object.entries(values)) {
    const base = defaults[key];
    if (base !== undefined ? value !== undefined && value !== base : value !== undefined && value !== '' && value !== false) n++;
  }
  return n;
}

/** The phone's filter button label: "Filters", or "Filters (n)" while n filters are set. */
export const filterButtonLabel = (active: number) => (active > 0 ? `Filters (${active})` : 'Filters');
