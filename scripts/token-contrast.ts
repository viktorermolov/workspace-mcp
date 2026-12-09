/**
 * Contrast of the dashboard's colour tokens (redesign spec 4.4, #447).
 *
 *   node scripts/token-contrast.ts            prints a Markdown table of every pair, light and dark
 *
 * Reads the light `:root` block and the two dark blocks of `ui/src/styles.css` (system dark and the
 * Settings > Appearance override, which must be identical), resolves `var()` references, and computes the
 * WCAG 2 contrast ratio of each text/background pair: 4.5:1 for text, 3:1 for control borders, focus rings
 * and other non-text marks.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const STYLES = fileURLToPath(new URL('../ui/src/styles.css', import.meta.url));

export type Theme = 'light' | 'dark';
export type Tokens = Record<string, string>;

/** The `--name: value;` declarations of the block that starts right after `opener`. */
function block(css: string, opener: string): Tokens {
  const at = css.indexOf(opener);
  if (at < 0) throw new Error(`token block not found: ${opener}`);
  const body = css.slice(at + opener.length, css.indexOf('}', at));
  const tokens: Tokens = {};
  for (const m of body.matchAll(/--([\w-]+):\s*([^;]+);/g)) tokens[m[1]!] = m[2]!.trim();
  return tokens;
}

export function readTokens(css = readFileSync(STYLES, 'utf8')) {
  const light = block(css, ':root {\n  color-scheme: light dark;');
  const systemDark = block(css, "@media (prefers-color-scheme: dark) {\n  :root:not([data-theme='light']) {");
  const chosenDark = block(css, ":root[data-theme='dark'] {");
  return { light, systemDark, chosenDark, dark: { ...light, ...chosenDark } as Tokens };
}

/** The colour a token resolves to (a 6-digit hex), following `var(--x)` within its theme. */
export function resolve(tokens: Tokens, value: string, depth = 0): string {
  if (depth > 10) throw new Error(`var() loop at ${value}`);
  const ref = /^var\(--([\w-]+)\)$/.exec(value.trim());
  if (ref) {
    const next = tokens[ref[1]!];
    if (next === undefined) throw new Error(`unknown token --${ref[1]}`);
    return resolve(tokens, next, depth + 1);
  }
  if (!/^#[0-9a-f]{6}$/i.test(value)) throw new Error(`not a 6-digit hex colour: ${value}`);
  return value.toLowerCase();
}

const channel = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
export function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => channel(Number.parseInt(hex.slice(i, i + 2), 16) / 255));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** Hue in degrees (0-360) of a hex colour. */
export function hue(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  if (d === 0) return 0;
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}

const TEXT = 4.5;
const MARK = 3;
const SURFACES = ['bg', 'surface', 'surface-2'];

/** Every pair the interface draws: [foreground, background, minimum, what it is]. */
export const PAIRS: [string, string, number, string][] = [
  ...['text', 'muted', 'neutral', 'accent-ink', 'success', 'warn', 'danger', 'review'].flatMap((fg) =>
    SURFACES.map((bg) => [fg, bg, TEXT, 'text'] as [string, string, number, string])),
  ['text', 'sidebar', TEXT, 'sidebar label'],
  ['muted', 'sidebar', TEXT, 'sidebar meta'],
  ['nav-active-text', 'nav-active-bg', TEXT, 'active nav item, primary button'],
  ['count-text', 'count-bg', TEXT, 'badge count'],
  ['text', 'accent-soft', TEXT, 'chip, notice'],
  ['accent-ink', 'accent-soft', TEXT, 'pill: In progress'],
  ['review', 'review-soft', TEXT, 'pill: In review'],
  ['danger', 'danger-soft', TEXT, 'pill: Blocked, error'],
  ['success-ink', 'success-soft', TEXT, 'pill: Done, Active'],
  ['warn', 'warn-soft', TEXT, 'pill: On staging, warning'],
  ['neutral', 'surface-2', TEXT, 'pill: Open, Idea'],
  ['text', 'add', TEXT, 'diff added line'],
  ['text', 'del', TEXT, 'diff removed line'],
  ...SURFACES.map((bg) => ['control-border', bg, MARK, 'form control border'] as [string, string, number, string]),
  ...SURFACES.map((bg) => ['focus', bg, MARK, 'focus ring'] as [string, string, number, string]),
  ...['state-open', 'state-in_progress', 'state-in_review', 'state-blocked', 'state-done'].map((fg) =>
    [fg, 'surface', MARK, 'status dot, lane rule'] as [string, string, number, string]),
];

export interface Row { theme: Theme; fg: string; bg: string; ratio: number; min: number; use: string; pass: boolean }

export function contrastRows(css?: string): Row[] {
  const { light, dark } = readTokens(css);
  const rows: Row[] = [];
  for (const [theme, tokens] of [['light', light], ['dark', dark]] as const) {
    for (const [fg, bg, min, use] of PAIRS) {
      const ratio = contrast(resolve(tokens, `var(--${fg})`), resolve(tokens, `var(--${bg})`));
      rows.push({ theme, fg, bg, ratio, min, use, pass: ratio >= min });
    }
  }
  return rows;
}

/** One Markdown table: each pair with its light and dark ratio. */
export function markdownTable(rows = contrastRows()): string {
  const out = ['| Foreground | Background | Use | Minimum | Light | Dark |', '|---|---|---|---|---|---|'];
  const light = rows.filter((r) => r.theme === 'light');
  for (const l of light) {
    const d = rows.find((r) => r.theme === 'dark' && r.fg === l.fg && r.bg === l.bg)!;
    const cell = (r: Row) => `${r.ratio.toFixed(2)}${r.pass ? '' : ' FAIL'}`;
    out.push(`| \`--${l.fg}\` | \`--${l.bg}\` | ${l.use} | ${l.min}:1 | ${cell(l)} | ${cell(d)} |`);
  }
  return out.join('\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const rows = contrastRows();
  console.log(markdownTable(rows));
  const failed = rows.filter((r) => !r.pass);
  if (failed.length) {
    console.error(`${failed.length} pair(s) below their minimum`);
    process.exitCode = 1;
  }
}
