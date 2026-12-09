import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import { contrastRows, hue, markdownTable, readTokens, resolve } from '../scripts/token-contrast.ts';
import { activeFilterCount, filterButtonLabel, PROJECT_STAGE, stagePill, TASK_STATUS, taskStatusPill, taskStatusWord } from '../ui/src/pills.ts';

const UI = new URL('../ui/', import.meta.url).pathname;

function filesOf(dir: string, ext: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return filesOf(path, ext);
    return entry.name.endsWith(ext) ? [path] : [];
  });
}
const cssFiles = (dir: string) => filesOf(dir, '.css');

describe('visual tokens (redesign spec 4.2-4.4, #447)', () => {
  it('every text/background pair meets WCAG AA in both themes (4.5:1 text, 3:1 borders and marks)', () => {
    const rows = contrastRows();
    assert.ok(rows.length >= 90, 'pairs of both themes are checked');
    const failed = rows.filter((r) => !r.pass).map((r) => `${r.theme} --${r.fg} on --${r.bg}: ${r.ratio.toFixed(2)} < ${r.min}`);
    assert.deepEqual(failed, []);
    assert.match(markdownTable(rows), /\| `--control-border` \| `--surface` \| form control border \| 3:1 \| 3\.62 \| 3\.79 \|/);
  });

  it('the system dark theme and the Appearance dark choice use the same values', () => {
    const { systemDark, chosenDark } = readTokens();
    assert.deepEqual(systemDark, chosenDark);
  });

  it('the accent is blue in both themes; the old violet accent is gone from the interface', () => {
    const { light, dark } = readTokens();
    for (const [theme, tokens] of [['light', light], ['dark', dark]] as const) {
      for (const name of ['accent', 'accent-ink', 'accent-soft', 'focus', 'nav-active-bg', 'segment-active-bg']) {
        const h = hue(resolve(tokens, `var(--${name})`));
        assert.ok(h >= 210 && h <= 235, `${theme} --${name} is blue (hue ${h.toFixed(0)})`);
      }
      // In review keeps a violet of its own, so it never reads as the accent.
      assert.ok(hue(resolve(tokens, 'var(--review)')) > 250, `${theme} --review is violet`);
    }
    const shipped = [...cssFiles(join(UI, 'src')), join(UI, 'index.html'), join(UI, 'public/manifest.webmanifest')];
    for (const file of shipped) {
      const text = readFileSync(file, 'utf8').toLowerCase();
      for (const old of ['#5b3fd6', '#5c3fdf', '#b09bf4', '#12111b']) assert.ok(!text.includes(old), `${file} still has ${old}`);
    }
  });

  it('colours are tokens: a hex colour appears only as the value of a custom property', () => {
    for (const file of cssFiles(join(UI, 'src'))) {
      const css = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      for (const [n, line] of css.split('\n').entries()) {
        if (/#[0-9a-f]{3,8}\b/i.test(line)) assert.match(line, /^\s*--[\w-]+:\s*#[0-9a-f]{3,8};/i, `${file}:${n + 1} hard-codes a colour`);
      }
    }
  });

  it('defines the type, spacing, shape and size scales', () => {
    const { light } = readTokens();
    assert.equal(light['type-title'], '650 28px/34px var(--font)');
    assert.equal(light['type-section'], '600 18px/24px var(--font)');
    assert.equal(light['type-body'], '400 16px/24px var(--font)');
    assert.equal(light['type-small'], '400 14px/20px var(--font)');
    assert.equal(light['type-caption'], '500 12px/16px var(--font)');
    assert.equal(light['type-number'], '650 28px/32px var(--font)');
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map((n) => light[`sp-${n}`]), ['4px', '8px', '12px', '16px', '24px', '32px', '48px']);
    assert.deepEqual([light['radius-sm'], light.radius, light['radius-pill']], ['8px', '12px', '999px']);
    assert.deepEqual([light.tap, light['row-min'], light['control-h'], light['tabbar-h']], ['44px', '56px', '40px', '64px']);
    const css = readFileSync(join(UI, 'src/styles.css'), 'utf8');
    assert.match(css, /@media \(max-width: 899px\) \{\n {2}:root \{\n {4}--type-title: 650 22px\/28px var\(--font\);/, 'phone title is 22/28');
    assert.match(css, /\ninput,\nselect,\ntextarea \{[^}]*border: 1px solid var\(--control-border\);/, 'form controls use the 3:1 border');
  });
});

describe('theme follows the system unless Appearance sets one (#447)', () => {
  const script = readFileSync(join(UI, 'public/assets/theme.js'), 'utf8');
  function firstPaint(saved: string | null | Error) {
    const calls: string[] = [];
    const documentElement = {
      setAttribute: (name: string, value: string) => calls.push(`set ${name}=${value}`),
      removeAttribute: (name: string) => calls.push(`remove ${name}`),
    };
    const localStorage = {
      getItem: () => {
        if (saved instanceof Error) throw saved;
        return saved;
      },
    };
    runInNewContext(script, { document: { documentElement }, localStorage });
    return calls;
  }

  it('without a saved choice, or when storage is blocked, the page follows the system', () => {
    assert.deepEqual(firstPaint(null), ['remove data-theme']);
    assert.deepEqual(firstPaint(new Error('blocked')), ['remove data-theme']);
    assert.deepEqual(firstPaint('auto'), ['remove data-theme']);
    assert.deepEqual(firstPaint('purple'), ['remove data-theme']);
  });

  it('a saved Light or Dark choice is painted first', () => {
    assert.deepEqual(firstPaint('light'), ['set data-theme=light']);
    assert.deepEqual(firstPaint('dark'), ['set data-theme=dark']);
  });

  it('the page itself carries no theme, and its browser colours match the new backgrounds', () => {
    const html = readFileSync(join(UI, 'index.html'), 'utf8');
    assert.match(html, /<html lang="en">/);
    assert.ok(!html.includes('data-theme'));
    assert.match(html, /theme-color" content="#0a1020" media="\(prefers-color-scheme: dark\)"/);
    assert.match(html, /theme-color" content="#f5f7fb" media="\(prefers-color-scheme: light\)"/);
  });
});

describe('status and stage pills (redesign spec 4.4)', () => {
  it('task statuses have one word and one tone each', () => {
    assert.deepEqual(
      Object.fromEntries(Object.entries(TASK_STATUS).map(([k, v]) => [k, `${v.word}/${v.tone}`])),
      {
        open: 'Open/neutral',
        in_progress: 'In progress/accent',
        in_review: 'In review/review',
        blocked: 'Blocked/danger',
        done: 'Done/ok',
        cancelled: 'Cancelled/neutral',
      },
    );
    assert.deepEqual(taskStatusPill('waiting_on_owner'), { word: 'Waiting on owner', tone: 'neutral', icon: 'dot' });
  });

  it('every screen prints a task status with the pill word, never the raw lowercase status', () => {
    assert.deepEqual(['open', 'in_progress', 'in_review', 'blocked', 'done', 'cancelled'].map(taskStatusWord),
      ['Open', 'In progress', 'In review', 'Blocked', 'Done', 'Cancelled']);
    assert.equal(taskStatusWord('waiting_on_owner'), 'Waiting on owner');
    const raw: string[] = [];
    for (const file of filesOf(join(UI, 'src'), '.tsx')) {
      for (const [n, line] of readFileSync(file, 'utf8').split('\n').entries()) {
        // label() only swaps underscores; a status printed through it reads "in progress" beside a pill's "In progress".
        if (/\blabel\(\s*(?:s|status|t\.status|item\.status|task\.status)\s*\)/.test(line)) raw.push(`${file}:${n + 1}`);
      }
    }
    assert.deepEqual(raw, []);
  });

  it('project stages have one word and one tone each; Paused is an outline pill', () => {
    assert.deepEqual(
      Object.fromEntries(Object.entries(PROJECT_STAGE).map(([k, v]) => [k, `${v.word}/${v.tone}${v.outline ? '/outline' : ''}`])),
      {
        idea: 'Idea/neutral',
        in_development: 'In development/accent',
        on_staging: 'On staging/warn',
        released: 'Released/ok',
        paused: 'Paused/neutral/outline',
      },
    );
    assert.equal(stagePill('archived').word, 'Archived');
  });

  it('the phone filter button counts filters that differ from their defaults', () => {
    assert.equal(activeFilterCount({ status: 'open', project: '', archived: false }, { status: 'open' }), 0);
    assert.equal(activeFilterCount({ status: 'blocked', project: 'p1', archived: true }, { status: 'open' }), 3);
    assert.equal(activeFilterCount({ status: undefined, agent: undefined }, { status: 'open' }), 0);
    assert.equal(filterButtonLabel(0), 'Filters');
    assert.equal(filterButtonLabel(2), 'Filters (2)');
  });

  it('the phone-only FilterBar buttons are hidden by a rule that outranks .btn', () => {
    // `.btn { display: inline-flex }` lands later in the built CSS, so a single-class rule loses to it.
    const tsx = readFileSync(join(UI, 'src/components.tsx'), 'utf8');
    assert.match(tsx, /class="btn ui-filter-toggle"/);
    assert.match(tsx, /class="btn btn-primary ui-filter-done"/);
    const css = readFileSync(join(UI, 'src/components.css'), 'utf8');
    assert.match(css, /\n\.ui-filter-bar \.ui-filter-toggle,\n\.ui-filter-bar \.ui-filter-done \{\n {2}display: none;\n\}/);
  });
});
