import { expect, test, type Page, pageLoaded } from './loaded.ts';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { registerOwner, startService } from '../test/helpers/harness.ts';

/** Redesign slice 4 (#447): blue tokens in both themes, a theme that follows the system, shared pills and rows. */

// Example data only.
const STATUSES = [
  ['Draft the release note', 'open', 'Open', 'badge-neutral'],
  ['Compare device layouts', 'in_progress', 'In progress', 'badge-accent'],
  ['Review dashboard copy', 'in_review', 'In review', 'badge-review'],
  ['Check the sample export', 'blocked', 'Blocked', 'badge-danger'],
  ['Publish build notes', 'done', 'Done', 'badge-ok'],
] as const;

/** Token values of redesign spec 4.4, as the browser reports them. */
const TOKENS = {
  light: { bg: 'rgb(245, 247, 251)', accent: 'rgb(37, 86, 217)', review: 'rgb(107, 63, 208)', neutral: 'rgb(91, 100, 117)', control: 'rgb(125, 135, 153)' },
  dark: { bg: 'rgb(10, 16, 32)', accent: 'rgb(59, 108, 240)', review: 'rgb(185, 163, 255)', neutral: 'rgb(154, 165, 184)', control: 'rgb(102, 119, 154)' },
} as const;

/** WCAG contrast of an element's colour (or border colour) against the first opaque background behind it. */
async function contrastOf(page: Page, selector: string, property: 'color' | 'borderTopColor' = 'color') {
  return page.locator(selector).first().evaluate((el, prop) => {
    const rgb = (s: string) => s.match(/\d+(?:\.\d+)?/g)!.slice(0, 4).map(Number);
    const lum = (s: string) => rgb(s).slice(0, 3).map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
      .reduce((n, v, i) => n + v * [0.2126, 0.7152, 0.0722][i]!, 0);
    const opaque = (node: Element | null): string => {
      for (let at = node; at; at = at.parentElement) {
        const bg = getComputedStyle(at).backgroundColor;
        const parts = rgb(bg);
        if (bg !== 'transparent' && (parts.length < 4 || parts[3]! > 0)) return bg;
      }
      return getComputedStyle(document.body).backgroundColor;
    };
    const fg = getComputedStyle(el)[prop as 'color'];
    const bg = prop === 'color' ? opaque(el) : opaque(el.parentElement);
    const [a, b] = [lum(fg), lum(bg)];
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  }, property);
}

async function setTheme(page: Page, theme: 'light' | 'dark') {
  await page.evaluate((value) => {
    localStorage.setItem('theme', value);
    document.documentElement.setAttribute('data-theme', value);
  }, theme);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

test.describe('visual tokens and shared components (#447)', () => {
  test.describe.configure({ mode: 'serial' });

  let server: Awaited<ReturnType<typeof startService>>;
  let owner: Awaited<ReturnType<typeof registerOwner>>['browser'];
  const ids: Record<string, string> = {};
  let projectId = '';

  test.beforeAll(async () => {
    server = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
    owner = (await registerOwner(server)).browser;
    await owner.json('/api/owner/roles', { json: { name: 'Operator', slug: 'operator', instruction: 'Check the release checklist.' } });
    const project = await owner.json<{ id: string }>('/api/owner/projects', { json: { name: 'Atlas', slug: 'atlas', focus: 'Prepare the next release' } });
    projectId = project.id;
    for (const [title, status] of STATUSES) {
      const task = await owner.json<{ id: string }>('/api/owner/tasks', { json: {
        title, status, project: project.id, role: 'operator',
        ...(status === 'blocked' ? { blocking_reason: 'Waiting for the test export' } : {}),
        ...(status === 'done' ? { result: 'Checked and closed.' } : {}),
      } });
      ids[status] = task.id;
    }
    // A task that waits for the blocked one, so the task page lists a relation with its status.
    ids.waiting = (await owner.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Announce the release', status: 'open', depends_on: [ids.blocked] } })).id;
    await owner.json('/api/owner/routines', { json: { name: 'Daily build check', role: 'operator', schedule: 'Weekdays at 09:00', status: 'enabled' } });
    await owner.json('/api/owner/documents', { json: { title: 'Launch guide', body: 'How a release ships.', kind: 'guide' } });
  });

  test.afterAll(async () => {
    await server.close();
  });

  test.beforeEach(async ({ page, context }, info) => {
    const phone = info.project.name === 'phone';
    await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));
  });

  test('the theme follows the system until Settings › Appearance sets one', async ({ page }) => {
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(server.base + '/settings');
      await expect(page.locator('html')).not.toHaveAttribute('data-theme', /.+/);
      await expect(page.locator('body')).toHaveCSS('background-color', TOKENS[scheme].bg);
      await expect(page.getByRole('radiogroup', { name: 'Theme' }).getByRole('radio', { name: 'System', exact: true }))
        .toHaveAttribute('aria-checked', 'true');
    }
    // The system is dark; the owner chooses Light, and the choice survives a reload.
    await page.getByRole('radiogroup', { name: 'Theme' }).getByRole('radio', { name: 'Light', exact: true }).click();
    await expect(page.locator('body')).toHaveCSS('background-color', TOKENS.light.bg);
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(page.locator('body')).toHaveCSS('background-color', TOKENS.light.bg);
    await page.getByRole('radiogroup', { name: 'Theme' }).getByRole('radio', { name: 'System', exact: true }).click();
    await expect(page.locator('body')).toHaveCSS('background-color', TOKENS.dark.bg);
  });

  test('blue accent, 3:1 form control borders and readable text in both themes', async ({ page }, info) => {
    const nav = info.project.name === 'phone' ? '.tabbar' : '.sidebar';
    for (const theme of ['light', 'dark'] as const) {
      await page.goto(server.base + '/tasks/new');
      await setTheme(page, theme);
      const phone = info.project.name === 'phone';
      await expect(page.locator(`${nav} a.on`)).toHaveCSS('background-color', phone
        ? (theme === 'light' ? 'rgb(230, 237, 252)' : 'rgb(27, 44, 85)') : TOKENS[theme].accent);
      await expect(page.locator(`${nav} a.on`)).toHaveCSS('color', phone
        ? (theme === 'light' ? TOKENS.light.accent : 'rgb(122, 162, 255)') : 'rgb(255, 255, 255)');
      await expect(page.locator(`${nav} a.on`)).toHaveAttribute('aria-current', 'page');
      expect(await contrastOf(page, `${nav} a.on`), `${theme} active nav`).toBeGreaterThanOrEqual(4.5);
      const title = page.getByRole('textbox', { name: /^Title/ });
      await expect(title).toBeVisible();
      await expect(title).toHaveCSS('border-top-color', TOKENS[theme].control);
      for (const control of ['main input:not([type=checkbox]):not([type=radio])', 'main select', 'main textarea']) {
        expect(await contrastOf(page, control, 'borderTopColor'), `${theme} ${control} border`).toBeGreaterThanOrEqual(3);
      }
      expect(await contrastOf(page, 'main h1'), `${theme} title`).toBeGreaterThanOrEqual(4.5);
      expect(await contrastOf(page, 'main .btn-primary'), `${theme} primary button`).toBeGreaterThanOrEqual(4.5);
    }
  });

  test('task status pills have one word and one colour per status, the same on every screen', async ({ page }) => {
    for (const theme of ['light', 'dark'] as const) {
      for (const [title, status, word, tone] of STATUSES) {
        await page.goto(`${server.base}/tasks/${ids[status]}`);
        await setTheme(page, theme);
        await expect(page.getByRole('heading', { name: title, level: 1 })).toBeVisible();
        const pill = page.locator('.task-detail-summary .status-pill');
        await expect(pill).toHaveText(word);
        await expect(pill).toHaveClass(new RegExp(`\\b${tone}\\b`));
        await expect(pill.locator('svg[aria-hidden="true"]')).toHaveCount(1);
        expect(await contrastOf(page, '.task-detail-summary .status-pill'), `${theme} ${word} pill`).toBeGreaterThanOrEqual(4.5);
      }
      await page.goto(`${server.base}/tasks/${ids.in_review}`);
      await setTheme(page, theme);
      await expect(page.locator('.task-detail-summary .status-pill')).toHaveCSS('color', TOKENS[theme].review);
      // The list's status dots use the same tokens as the pills.
      await page.goto(`${server.base}/tasks?status=all`);
      await setTheme(page, theme);
      const dot = (status: string) => page.locator(`.task-state.state-${status} i`).first();
      await expect(dot('in_review')).toHaveCSS('background-color', TOKENS[theme].review);
      await expect(dot('in_progress')).toHaveCSS('background-color', theme === 'light' ? TOKENS.light.accent : 'rgb(122, 162, 255)');
    }

    // The same capitalised word wherever a status is printed, not only in the pills.
    await page.goto(`${server.base}/tasks?status=all`);
    // On a phone the filters sit in the closed Filters sheet; the options are read there.
    const statusFilter = page.getByRole('combobox', { name: 'Status', exact: true, includeHidden: true });
    for (const [, status, word] of STATUSES) {
      await expect(page.locator(`.task-state.state-${status}`).first()).toHaveText(word);
      await expect(statusFilter.locator(`option[value="${status}"]`)).toHaveText(new RegExp(`^${word} \\(\\d+\\)$`));
    }
    // The list's group headings (spec 3.5, #368) use the same words.
    for (const [, status, word] of STATUSES) {
      const heading = page.locator(`#status-${status} h2`);
      await expect(heading).toHaveText(word);
      // innerText applies CSS text-transform, so this checks the word as displayed.
      expect(await heading.evaluate((el) => (el as HTMLElement).innerText.trim())).toBe(word);
    }
    await page.goto(`${server.base}/tasks/${ids.waiting}`);
    const dependsOn = page.locator('.task-relations').filter({ has: page.getByRole('heading', { name: 'Depends on', exact: true }) });
    const prerequisite = dependsOn.locator('li').filter({ has: page.getByRole('link', { name: 'Check the sample export', exact: true }) });
    await expect(prerequisite.locator('.status-pill')).toHaveText('Blocked');
    const unfinished = STATUSES.filter(([, status]) => status !== 'done');
    await page.goto(`${server.base}/projects/${projectId}`);
    for (const [title, , word] of unfinished) {
      await expect(page.locator('main .project-tasks .ui-list li').filter({ has: page.getByText(title, { exact: true }) }).locator('.status-pill')).toHaveText(word);
    }
    await page.goto(`${server.base}/roles/operator`);
    for (const [title, , word] of unfinished) {
      await expect(page.locator('main .list li').filter({ has: page.getByText(title, { exact: true }) }).locator('.muted.small')).toHaveText(word);
    }
  });

  test('FilterBar shows its Filters and Done buttons only on a phone', async ({ page }, info) => {
    const phone = info.project.name === 'phone';
    await page.goto(server.base + '/settings');
    await expect(page.getByRole('heading', { name: 'Settings', level: 1, exact: true })).toBeVisible();
    // FilterBar's markup (ui/src/components.tsx) on a real page, so the built stylesheet decides what shows;
    // screens adopt the component in later slices.
    await page.evaluate(() => {
      const el = (tag: string, cls: string, text = '') => Object.assign(document.createElement(tag), { className: cls, textContent: text });
      const bar = el('div', 'ui-filter-bar');
      const controls = el('div', 'ui-filter-controls');
      controls.setAttribute('role', 'group');
      controls.setAttribute('aria-label', 'Sample filters');
      const select = el('select', '');
      select.setAttribute('aria-label', 'Sample status');
      select.append(Object.assign(document.createElement('option'), { value: 'open', textContent: 'Open' }));
      controls.append(select, Object.assign(el('button', 'btn btn-primary ui-filter-done', 'Done'), { type: 'button' }));
      bar.append(Object.assign(el('button', 'btn ui-filter-toggle', 'Filters'), { type: 'button' }), controls);
      document.querySelector('main')!.prepend(bar);
    });
    const toggle = page.locator('.ui-filter-toggle');
    const done = page.locator('.ui-filter-done');
    const controls = page.getByRole('group', { name: 'Sample filters' });
    if (!phone) {
      await expect(controls).toBeVisible();
      await expect(toggle).toBeHidden();
      await expect(done).toBeHidden();
      return;
    }
    await expect(toggle).toBeVisible();
    await expect(controls).toBeHidden();
    await expect(done).toBeHidden();
    await page.locator('.ui-filter-bar').evaluate((bar) => bar.classList.add('open'));
    await expect(controls).toBeVisible();
    await expect(done).toBeVisible();
  });

  test('list rows on More and Settings are whole-row links at least 56 px tall', async ({ page }, info) => {
    const lists = info.project.name === 'phone' ? [['/more', 'More'], ['/settings', 'Settings']] : [['/settings', 'Settings']];
    for (const [path, name] of lists) {
      await page.goto(server.base + path);
      // The shell renders the screen only after its /me request returns, which can be after the load event:
      // wait for the list itself before counting its rows, as count() reads the page once and does not retry.
      const list = page.getByRole('list', { name, exact: true });
      await expect(list).toBeVisible();
      const rows = list.getByRole('link');
      // More exposes Inbox and Projects directly in 0.26; historic routine navigation stays hidden.
      await expect(rows).toHaveCount(name === 'More' ? 5 : 8);
      if (name === 'More') expect(await rows.evaluateAll((links) => links.map((link) => link.getAttribute('href'))))
        .toEqual(['/inbox', '/projects', '/documents', '/activity', '/settings']);
      for (const row of await rows.all()) {
        const box = (await row.boundingBox())!;
        expect(box.height, await row.innerText()).toBeGreaterThanOrEqual(56);
        await expect(row.locator('.ui-list-row-chevron')).toHaveAttribute('aria-hidden', 'true');
      }
      await pageLoaded(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    }
  });

  test('screenshots of the main screens at 375 × 812 and 1280 × 800, light and dark', async ({ page }, info) => {
    // Optional screenshots for review: CI sets SCREENSHOT_DIR outside the repository and uploads it.
    const shots = process.env.SCREENSHOT_DIR;
    test.skip(!shots, 'SCREENSHOT_DIR is not set');
    const dir = join(shots!, '447');
    mkdirSync(dir, { recursive: true });
    const phone = info.project.name === 'phone';
    const screens = [
      ['home', '/', 'Home'], ['inbox', '/inbox', 'Inbox'], ['projects', '/projects', 'Projects'], ['tasks', '/tasks', 'Tasks'],
      ['task', `/tasks/${ids.in_review}`, 'Review dashboard copy'], ['new-task', '/tasks/new', 'New task'], ['team', '/team', 'Team'],
      ['documents', '/documents', 'Documents'], ['activity', '/activity', 'Activity'],
      ['settings', '/settings', 'Settings'], ...(phone ? [['more', '/more', 'More']] : []),
    ] as const;
    for (const [name, path, heading] of screens) {
      await page.goto(server.base + path);
      await expect(page.getByRole('heading', { name: heading, level: 1, exact: true })).toBeVisible();
      const { width, height } = page.viewportSize()!;
      for (const theme of ['light', 'dark'] as const) {
        await setTheme(page, theme);
        await page.screenshot({ path: join(dir, `447-${name}-${width}x${height}-${theme}.png`), fullPage: false });
      }
      if (phone) {
        const bar = (await page.locator('.tabbar').boundingBox())!;
        expect(Math.abs(bar.y + bar.height - 812)).toBeLessThanOrEqual(1);
      }
    }
  });
});
