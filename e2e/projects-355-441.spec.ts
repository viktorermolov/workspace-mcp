import { expect, test, type Dialog, type Page, pageLoaded } from './loaded.ts';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { run } from '../src/db/db.ts';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from '../test/helpers/harness.ts';

// Example data only: made-up projects, versions and an agent named Ada on an example platform.
const WHO = { claimed_role: 'lead', agent: 'ada' };

/** Sorted as the spec orders them: On staging, In development, Released, Idea, Paused, not set; then by name. */
const ORDER = ['Aurora', 'Beacon', 'Atlas', 'Cinder', 'Delta', 'Echo', 'Foxtrot'];

async function seed(env: TestEnv, owner: Browser) {
  await owner.json('/api/owner/roles', { json: { name: 'Lead', slug: 'lead', instruction: 'Lead the releases.' } });
  const project = (json: Record<string, unknown>) => owner.json<{ id: string; slug: string }>('/api/owner/projects', { json });
  const { client } = await connectAgent(env, owner, 'Example platform');
  try {
    const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const platform = connections.find((c) => c.name === 'Example platform')!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(platform)}/roles`, { json: { roles: ['lead'], confirm: true } });
    await owner.json('/api/owner/agents', { json: { name: 'Ada', platform, roles: ['lead'] } });
    // Set by an agent that is still in the workspace.
    const beacon = await call<{ id: string }>(client, 'save_project', {
      name: 'Beacon', slug: 'beacon', stage: 'on_staging', live_version: '1.2.0', next_version: '1.3.0', owner_role: 'lead', ...WHO,
    });
    await project({ name: 'Aurora', slug: 'aurora', stage: 'on_staging', next_version: '0.9.0' });
    const atlas = await project({
      name: 'Atlas', slug: 'atlas', stage: 'in_development', live_version: '2.0.0', next_version: '2.1.0', owner_role: 'lead',
      focus: 'Ship the export screen', state: 'Waiting on the review of the export screen.', description: 'A sample project.',
    });
    const cinder = await project({ name: 'Cinder', slug: 'cinder', stage: 'released', live_version: '3.0.0' });
    // Set by an agent that no longer exists: the list falls back to its short name.
    run(env.svc.db, "UPDATE project SET stage_updated_by = 'agent:gone' WHERE id = ?", cinder.id);
    await project({ name: 'Delta', slug: 'delta', stage: 'idea', next_version: '0.1.0' });
    await project({ name: 'Echo', slug: 'echo', stage: 'paused' });
    await project({ name: 'Foxtrot', slug: 'foxtrot' });
    const old = await project({ name: 'Old site', slug: 'old-site', stage: 'released', live_version: '0.5.0' });
    await owner.json('/api/owner/archive', { json: { type: 'project', id: old.id } });

    const task = (json: Record<string, unknown>) => owner.json('/api/owner/tasks', { json: { role: 'lead', ...json } });
    await task({ title: 'Check the staging build', project: beacon.id });
    for (const n of [1, 2, 3]) await task({ title: `Finished step ${n}`, project: beacon.id, status: 'done' });
    await task({ title: 'Fix the export header', project: atlas.id, status: 'blocked', blocking_reason: 'Needs the sample file' });
    await task({ title: 'Review the export copy', project: atlas.id, status: 'in_review' });
    await task({ title: 'Build the export screen', project: atlas.id, status: 'in_progress' });
    await task({ title: 'Write the release note', project: atlas.id });
    await owner.json('/api/owner/documents', { json: { title: 'Export plan', body: 'Steps for the export.', attach_to: { type: 'project', id: atlas.id } } });
    return { atlas: atlas.id, beacon: beacon.id };
  } finally {
    await client.close();
  }
}

const noSideScroll = async (page: Page) => {
  await pageLoaded(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
};
const rowOf = (page: Page, name: string) => page.locator('.project-row').filter({ has: page.locator('.project-cell-name strong', { hasText: new RegExp(`^${name}$`) }) });

async function capture(page: Page, name: string) {
  const shots = process.env.SCREENSHOT_DIR;
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((mode) => document.documentElement.setAttribute('data-theme', mode), theme);
    await page.screenshot({ path: join(shots, `355-${name}-${page.viewportSize()!.width}-${theme}.png`), fullPage: false });
  }
  await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
}

test('Projects list and project page with stage and versions (#355, #441)', async ({ page, context }, info) => {
  test.setTimeout(150_000);
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    const ids = await seed(env, owner);
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));
    const toggle = page.locator('.ui-filter-toggle');
    const filters = page.getByRole('group', { name: 'Project filters', includeHidden: true });
    const open = async () => {
      if (phone && (await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
    };
    const done = async () => {
      if (phone) await filters.getByRole('button', { name: 'Done', exact: true }).click();
    };
    const names = page.locator('.project-row .project-cell-name strong');

    await test.step('every project with its stage, version line, progress, owner role and who set the stage', async () => {
      await page.goto(`${env.base}/projects`);
      await expect(page.getByRole('heading', { name: 'Projects', exact: true, level: 1 })).toBeVisible();
      await expect(page.locator('main .page-subtitle')).toHaveText('Every project, its stage, version and progress');
      await expect(names).toHaveText(ORDER);

      const beacon = rowOf(page, 'Beacon');
      await expect(beacon.getByRole('link', { name: 'Beacon', exact: true })).toHaveAttribute('href', '/projects/beacon');
      await expect(beacon.locator('.status-pill')).toHaveText('On staging');
      await expect(beacon.locator('.project-cell-version > span').first()).toHaveText('Live 1.2.0 · Staging 1.3.0');
      await expect(beacon.locator('.project-progress-counts')).toHaveText('1 open · 3 done');
      await expect(beacon.locator('.project-progress-percent')).toHaveText('75%');
      await expect(beacon.getByRole('progressbar', { name: 'Beacon: 75% done', includeHidden: true })).toHaveJSProperty('value', 3);
      await expect(beacon.locator('.project-cell-owner')).toHaveText('Owner role: Lead');
      if (!phone) await expect(beacon.locator('.project-cell-set')).toHaveText(/^Stage set .+ by Ada \(Example platform\)$/);

      // Version line cases (spec 3.3): Next when not on staging, a missing part left out, none at all.
      await expect(rowOf(page, 'Atlas').locator('.project-cell-version > span').first()).toHaveText('Live 2.0.0 · Next 2.1.0');
      await expect(rowOf(page, 'Aurora').locator('.project-cell-version > span').first()).toHaveText('Staging 0.9.0');
      await expect(rowOf(page, 'Cinder').locator('.project-cell-version > span').first()).toHaveText('Live 3.0.0');
      await expect(rowOf(page, 'Delta').locator('.project-cell-version > span').first()).toHaveText('Next 0.1.0');
      await expect(rowOf(page, 'Echo').locator('.project-no-version')).toHaveText('No version');
      await expect(rowOf(page, 'Foxtrot').locator('.project-cell-stage')).toHaveText('No stage');
      await expect(rowOf(page, 'Atlas').locator('.project-progress-counts')).toHaveText('4 open · 0 done');
      await expect(rowOf(page, 'Atlas').locator('.project-progress-percent')).toHaveText('0%');
      await expect(rowOf(page, 'Echo').locator('.project-progress')).toHaveText('No tasks yet');
      await expect(rowOf(page, 'Echo').locator('.project-cell-owner')).toHaveText('Owner role: No owner role');
      if (!phone) {
        await expect(rowOf(page, 'Atlas').locator('.project-cell-set')).toHaveText(/^Stage set .+ by you$/);
        // The agent that set Cinder's stage is gone: its short name stands in, and nothing breaks.
        await expect(rowOf(page, 'Cinder').locator('.project-cell-set')).toHaveText(/^Stage set .+ by gone$/);
        await expect(rowOf(page, 'Foxtrot').locator('.project-cell-set')).toHaveText('Stage not set yet');
      }
      // The archived project and the old "Projects and documents" sections are not on the page.
      await expect(rowOf(page, 'Old site')).toHaveCount(0);
      for (const gone of ['Rules and instructions', 'Working rules', 'Documents']) {
        await expect(page.locator('main').getByRole('heading', { name: gone, exact: true })).toHaveCount(0);
      }
      await noSideScroll(page);
      await capture(page, 'list');
    });

    await test.step('the task counts link to the open tasks of the project, beside the link to the project', async () => {
      // Two sibling links per row with tasks, never one inside the other (#355).
      await expect(page.locator('.project-row a a')).toHaveCount(0);
      await expect(page.locator('.project-row-link .project-progress-counts')).toHaveCount(0);
      const beacon = rowOf(page, 'Beacon');
      await expect(beacon.getByRole('link')).toHaveCount(2);
      await expect(rowOf(page, 'Echo').getByRole('link')).toHaveCount(1);
      const counts = beacon.getByRole('link', { name: '1 open · 3 done, tasks in Beacon', exact: true });
      await expect(counts).toHaveAttribute('href', '/tasks?project=beacon');
      await expect(counts).toHaveText('1 open · 3 done');
      await expect(rowOf(page, 'Atlas').getByRole('link', { name: '4 open · 0 done, tasks in Atlas', exact: true }))
        .toHaveAttribute('href', '/tasks?project=atlas');
      // In the order they are seen: the project, then its tasks.
      await expect(beacon.getByRole('link')).toHaveText(['Beacon', '1 open · 3 done']);
      // A tap target of at least 44 px on a phone (spec 4.3).
      if (phone) expect((await counts.boundingBox())!.height).toBeGreaterThanOrEqual(44);

      // The Tasks list opens filtered to the project and, by default, to its open tasks.
      await counts.click();
      await expect(page).toHaveURL(/\/tasks\?project=beacon$/);
      await expect(page.getByRole('heading', { name: 'Tasks', exact: true, level: 1 })).toBeVisible();
      await expect(page.locator('.task-title')).toHaveText(['Check the staging build']);
      await page.goBack();
      await expect(page).toHaveURL(/\/projects$/);
      await expect(names).toHaveText(ORDER);

      // The rest of the row still opens the project page: the whole row is its link (spec 3.3).
      const version = (await rowOf(page, 'Cinder').locator('.project-cell-version').boundingBox())!;
      await page.mouse.click(version.x + 4, version.y + version.height / 2);
      await expect(page).toHaveURL(/\/projects\/cinder$/);
      await expect(page.getByRole('heading', { name: 'Cinder', exact: true, level: 1 })).toBeVisible();
      await page.goBack();
      await expect(names).toHaveText(ORDER);
    });

    await test.step('a phone shows each project as a card', async () => {
      const beacon = rowOf(page, 'Beacon');
      if (phone) {
        await expect(page.locator('.project-table-head')).toBeHidden();
        await expect(beacon.locator('.project-cell-owner')).toBeHidden();
        await expect(beacon.locator('.project-cell-set')).toBeHidden();
        await expect(beacon.locator('.project-set-short')).toBeVisible();
        await expect(beacon.locator('.project-set-short')).toContainText('set');
        const card = (await beacon.boundingBox())!;
        expect(card.width).toBeLessThanOrEqual(375);
        const name = (await beacon.locator('.project-cell-name').boundingBox())!;
        const pill = (await beacon.locator('.project-cell-stage').boundingBox())!;
        const version = (await beacon.locator('.project-cell-version').boundingBox())!;
        const tasks = (await beacon.locator('.project-cell-tasks').boundingBox())!;
        // Name and stage share the first line; the version line and the progress follow.
        expect(Math.abs(pill.y - name.y)).toBeLessThan(name.height);
        expect(version.y).toBeGreaterThanOrEqual(name.y + name.height - 1);
        expect(tasks.y).toBeGreaterThanOrEqual(version.y + version.height - 1);
      } else {
        await expect(page.locator('.project-table-head')).toBeVisible();
        await expect(beacon.locator('.project-set-short')).toBeHidden();
        const boxes = await Promise.all(['name', 'stage', 'version', 'tasks', 'owner', 'set']
          .map(async (cell) => (await beacon.locator(`.project-cell-${cell}`).boundingBox())!));
        for (let i = 1; i < boxes.length; i++) expect(boxes[i]!.x).toBeGreaterThan(boxes[i - 1]!.x);
      }
    });

    await test.step('the Stage filter and Show archived', async () => {
      await open();
      await filters.getByRole('combobox', { name: 'Stage', exact: true, includeHidden: true }).selectOption({ label: 'On staging' });
      await done();
      await expect(page).toHaveURL(/\/projects\?stage=on_staging$/);
      await expect(names).toHaveText(['Aurora', 'Beacon']);
      // The phone-only buttons stay hidden on a computer (their rule must outrank .btn's display).
      if (phone) await expect(toggle).toHaveText(/Filters.*1/);
      else await expect(toggle).toBeHidden();
      await page.reload();
      await expect(names).toHaveText(['Aurora', 'Beacon']);

      await open();
      await filters.getByRole('combobox', { name: 'Stage', exact: true, includeHidden: true }).selectOption({ label: 'Released' });
      await filters.getByRole('checkbox', { name: 'Show archived', includeHidden: true }).check();
      await done();
      await expect(page).toHaveURL(/\/projects\?stage=released&archived=1$/);
      await expect(names).toHaveText(['Cinder', 'Old site']);
      await expect(rowOf(page, 'Old site').locator('.project-cell-name')).toContainText('Archived');
      await capture(page, 'filtered');

      await open();
      await filters.getByRole('combobox', { name: 'Stage', exact: true, includeHidden: true }).selectOption({ label: 'Paused' });
      await filters.getByRole('checkbox', { name: 'Show archived', includeHidden: true }).uncheck();
      await done();
      await expect(names).toHaveText(['Echo']);
      await open();
      await filters.getByRole('combobox', { name: 'Stage', exact: true, includeHidden: true }).selectOption({ label: 'Idea' });
      await filters.getByRole('checkbox', { name: 'Show archived', includeHidden: true }).check();
      await done();
      await expect(names).toHaveText(['Delta']);
      await open();
      await filters.getByRole('button', { name: 'Clear filters', includeHidden: true }).click();
      await done();
      await expect(page).toHaveURL(/\/projects$/);
      await expect(names).toHaveText(ORDER);
    });

    await test.step('the project page: facts, status note, focus, open tasks by status, documents, description', async () => {
      await rowOf(page, 'Atlas').locator('.project-row-link').click();
      await expect(page).toHaveURL(/\/projects\/atlas$/);
      await expect(page.getByRole('heading', { name: 'Atlas', exact: true, level: 1 })).toBeVisible();
      await expect(page.locator('.project-summary .status-pill')).toHaveText('In development');
      const facts = page.locator('.project-facts');
      const fact = (label: string) => facts.locator('div').filter({ has: page.locator('dt', { hasText: new RegExp(`^${label}$`) }) }).locator('dd');
      await expect(fact('Stage')).toHaveText('In development');
      await expect(fact('Live version')).toHaveText('2.0.0');
      await expect(fact('Next version')).toHaveText('2.1.0');
      await expect(fact('Stage set')).toHaveText(/ by you$/);
      await expect(fact('Owner role').getByRole('link', { name: 'Lead' })).toHaveAttribute('href', '/roles/lead');
      await expect(page.locator('.project-status')).toContainText('Waiting on the review of the export screen.');
      await expect(page.locator('.project-focus')).toContainText('Ship the export screen');
      const tasks = page.locator('.project-tasks');
      await expect(tasks.locator('.ui-section-head .ui-section-count')).toHaveText('4');
      await expect(tasks.locator('h3')).toHaveText(['Blocked 1', 'In review 1', 'In progress 1', 'Open 1']);
      await expect(tasks.getByRole('link', { name: 'All tasks in Atlas' })).toHaveAttribute('href', '/tasks?project=atlas');
      await expect(page.locator('.project-documents').getByRole('link', { name: /Export plan/ })).toBeVisible();
      await expect(page.locator('.project-routines')).toContainText('No routines for this project.');
      // GitHub issues appear only for a project with a mapped repository.
      await expect(page.getByRole('heading', { name: 'GitHub issues' })).toHaveCount(0);
      await expect(page.locator('.project-description')).toContainText('A sample project.');
      // #443: paragraphs of the description are commented here, on the project page; there is no reader link.
      await expect(page.locator('.project-description .md-commentable')).toBeVisible();
      await expect(page.getByRole('link', { name: 'Comment on a paragraph' })).toHaveCount(0);

      const box = async (cls: string) => (await page.locator(cls).boundingBox())!;
      // Requests between agents (#444) follows Open tasks in the left column.
      const order = ['.project-facts', '.project-status', '.project-focus', '.project-tasks', '.project-requests', '.project-routines', '.project-documents', '.project-description'];
      const [factsBox, status, focus, open, requests, routines, docs, description] = await Promise.all(order.map(box));
      // The markup is in the phone order of spec 3.4 at every width; only the layout differs (WCAG 1.3.2).
      expect(await page.evaluate((sel) => {
        const all = [...document.querySelectorAll<HTMLElement>(sel.join(', '))];
        return all.map((el) => sel.findIndex((s) => el.matches(s)));
      }, order)).toEqual(order.map((_, k) => k));
      if (phone) {
        // One column in the spec's order: Facts, Status note, Current focus, Open tasks, Requests, Routines, Documents, Description.
        const ys = [factsBox, status, focus, open, requests, routines, docs, description].map((b) => b.y);
        expect([...ys].sort((a, b) => a - b)).toEqual(ys);

        // Tab order follows what is seen, top to bottom (WCAG 2.4.3).
        const stops = page.locator('.project-page').locator('a[href], button, input, select, textarea');
        const n = await stops.count();
        expect(n).toBeGreaterThan(4);
        await stops.first().focus();
        const seen: { y: number; section: string }[] = [];
        for (let k = 0; k < n; k++) {
          if (k) await page.keyboard.press('Tab');
          seen.push(await page.evaluate((sel) => {
            const el = document.activeElement as HTMLElement;
            const section = sel.find((s) => el.closest(s)) ?? 'outside';
            return { y: el.getBoundingClientRect().top + window.scrollY, section };
          }, order));
        }
        expect(seen.map((s) => s.section).filter((s, k, all) => s !== all[k - 1]))
          .toEqual(['.project-facts', '.project-tasks', '.project-documents', '.project-description']);
        for (let k = 1; k < seen.length; k++) expect(seen[k]!.y).toBeGreaterThanOrEqual(seen[k - 1]!.y - 1);
      } else {
        // Two columns: the facts sit right of the status note, the documents right of the open tasks.
        expect(factsBox.x).toBeGreaterThan(status.x + status.width - 1);
        expect(docs.x).toBeGreaterThan(open.x + open.width - 1);
        expect(focus.y).toBeGreaterThan(status.y);
        expect(description.y).toBeGreaterThan(open.y);
        // Each column at its own height: the side sections follow the facts, the description the requests under the open tasks.
        expect(routines.x).toBeGreaterThan(open.x + open.width - 1);
        expect(routines.y).toBeGreaterThan(factsBox.y + factsBox.height - 1);
        expect(routines.y).toBeLessThan(open.y + open.height);
        expect(requests.y - (open.y + open.height)).toBeLessThanOrEqual(32);
        expect(description.y - (requests.y + requests.height)).toBeLessThanOrEqual(32);
        // A tall right column (many documents and issues) must not push the description away from the open tasks.
        await page.locator('.project-side').evaluate((el) => { (el as HTMLElement).style.minHeight = '1600px'; });
        const [tallRequests, tallDescription, tallSide] = await Promise.all(['.project-requests', '.project-description', '.project-side'].map(box));
        expect(tallSide.height).toBeGreaterThanOrEqual(1600);
        expect(tallDescription.y - (tallRequests.y + tallRequests.height)).toBeLessThanOrEqual(32);
        await page.locator('.project-side').evaluate((el) => { (el as HTMLElement).style.minHeight = ''; });
      }
      await noSideScroll(page);
      await capture(page, 'page');
    });

    await test.step('editing the stage refuses On staging without a version, next to the field and above Save', async () => {
      await page.getByRole('button', { name: 'Edit project' }).click();
      // The select's accessible name also carries its chosen option, so it is found by its field's label.
      const stage = page.locator('.project-form .field').filter({ has: page.locator('.field-label', { hasText: /^Stage$/ }) }).locator('select');
      const next = page.getByLabel('Next version');
      await expect(stage).toHaveValue('in_development');
      await expect(page.getByLabel('Live version')).toHaveValue('2.0.0');
      await expect(next).toHaveValue('2.1.0');
      await stage.selectOption({ label: 'On staging' });
      await next.fill('');
      const message = 'Enter the version that is on staging.';
      await expect(page.locator('#project-next-version-error')).toHaveText(message);
      await expect(next).toHaveAttribute('aria-invalid', 'true');
      await expect(next).toHaveAttribute('aria-describedby', 'project-next-version-error');
      const alert = page.locator('.project-form').getByRole('alert');
      await expect(alert).toHaveText(message);
      const save = page.getByRole('button', { name: 'Save', exact: true });
      expect((await alert.boundingBox())!.y).toBeLessThan((await save.boundingBox())!.y);
      await capture(page, 'edit-error');
      await save.click();
      await expect(next).toBeFocused();
      await expect(page.getByLabel('Next version')).toBeVisible();

      await next.fill('2.1.0');
      await expect(page.locator('#project-next-version-error')).toHaveCount(0);
      await expect(alert).toHaveCount(0);
      await page.getByLabel('Live version').fill('2.0.1');
      await save.click();
      await expect(page.getByRole('button', { name: 'Edit project' })).toBeVisible();
      await expect(page.locator('.project-summary .status-pill')).toHaveText('On staging');
      const facts = page.locator('.project-facts');
      await expect(facts).toContainText('2.0.1');
      await expect(facts.locator('div').filter({ has: page.locator('dt', { hasText: /^Stage set$/ }) }).locator('dd')).toHaveText(/ by you$/);
      await page.goto(`${env.base}/projects`);
      await expect(rowOf(page, 'Atlas').locator('.project-cell-version > span').first()).toHaveText('Live 2.0.1 · Staging 2.1.0');
      await expect(names).toHaveText(['Atlas', 'Aurora', 'Beacon', 'Cinder', 'Delta', 'Echo', 'Foxtrot']);
    });

    await test.step('leaving with unsaved input asks first', async () => {
      const asked: string[] = [];
      const answer = (accept: boolean) => page.once('dialog', (d) => {
        asked.push(d.message());
        void (accept ? d.accept() : d.dismiss());
      });
      // Opened from the list, the back link goes back through history: it asks once, and only once.
      await rowOf(page, 'Atlas').locator('.project-row-link').click();
      await page.getByRole('button', { name: 'Edit project' }).click();
      const focus = page.getByLabel('Current focus');
      await focus.fill('A change not saved yet');
      answer(false);
      await page.getByRole('link', { name: 'Back to Projects', exact: true }).click();
      await expect.poll(() => asked.length).toBe(1);
      expect(asked[0]).toBe('You have unsaved changes. Leave this page and discard them?');
      await expect(page).toHaveURL(/\/projects\/atlas$/);
      await expect(focus).toHaveValue('A change not saved yet');
      answer(true);
      await page.getByRole('link', { name: 'Back to Projects', exact: true }).click();
      await expect(page).toHaveURL(/\/projects$/);
      await expect(names).toHaveText(['Atlas', 'Aurora', 'Beacon', 'Cinder', 'Delta', 'Echo', 'Foxtrot']);
      expect(asked).toHaveLength(2);

      // Any other link in the app asks too.
      await page.goto(`${env.base}/projects/atlas?edit=1`);
      await page.getByLabel('Current focus').fill('Another change not saved');
      answer(true);
      await page.locator(phone ? 'nav.tabbar' : 'nav.sidebar').getByRole('link', { name: phone ? 'Inbox' : 'Tasks' }).first().click();
      await expect(page).toHaveURL(phone ? /\/inbox/ : /\/tasks/);
      expect(asked).toHaveLength(3);

      // Cancel discards on purpose and does not ask.
      await page.goto(`${env.base}/projects/atlas?edit=1`);
      await page.getByLabel('Current focus').fill('Another change');
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Edit project' })).toBeVisible();
      await expect(page.locator('.project-focus')).toContainText('Ship the export screen');
      expect(asked).toHaveLength(3);
    });

    await test.step('the browser\'s own Back with unsaved input: refused, page and address stay in step; confirmed, it leaves', async () => {
      const asked: string[] = [];
      const answers: boolean[] = [];
      const onDialog = (d: Dialog) => {
        asked.push(d.message());
        void (answers.shift() ? d.accept() : d.dismiss());
      };
      page.on('dialog', onDialog);
      try {
        await page.goto(`${env.base}/projects`);
        await rowOf(page, 'Atlas').locator('.project-row-link').click();
        await expect(page).toHaveURL(/\/projects\/atlas$/);
        await page.getByRole('button', { name: 'Edit project' }).click();
        const focus = page.getByLabel('Current focus');
        await focus.fill('Kept through Back');

        // "Skip to content" adds a history entry on the same page without a position of its own: it does not
        // ask, and Back to the page itself does not ask either.
        await page.locator('a.skip').focus();
        await page.keyboard.press('Enter');
        await expect(page).toHaveURL(/\/projects\/atlas#main$/);
        await page.evaluate(() => history.back());
        await expect(page).toHaveURL(/\/projects\/atlas$/);
        await expect(focus).toHaveValue('Kept through Back');
        expect(asked).toHaveLength(0);

        // Back to the list asks; refused, the address returns to the project and the input stays.
        answers.push(false);
        await page.evaluate(() => history.back());
        await expect.poll(() => asked.length).toBe(1);
        expect(asked[0]).toBe('You have unsaved changes. Leave this page and discard them?');
        await expect(page).toHaveURL(/\/projects\/atlas$/);
        await expect(page.getByRole('heading', { name: 'Atlas', exact: true, level: 1 })).toBeVisible();
        await expect(focus).toHaveValue('Kept through Back');

        // The next Back is not swallowed: it asks again and, confirmed, leaves for the list.
        answers.push(true);
        await page.evaluate(() => history.back());
        await expect.poll(() => asked.length).toBe(2);
        await expect(page).toHaveURL(/\/projects$/);
        await expect(names).toHaveText(['Atlas', 'Aurora', 'Beacon', 'Cinder', 'Delta', 'Echo', 'Foxtrot']);

        // Forward again returns to the project without asking: nothing is unsaved there now.
        await page.evaluate(() => history.forward());
        await expect(page).toHaveURL(/\/projects\/atlas$/);
        await expect(page.getByRole('button', { name: 'Edit project' })).toBeVisible();
        expect(asked).toHaveLength(2);
      } finally {
        page.off('dialog', onDialog);
      }
    });

    await test.step('the tab\'s "Leave site?" handler is registered only while input is unsaved', async () => {
      // Count the page's beforeunload handlers as it adds and removes them.
      await page.addInitScript(() => {
        const live = new Set<unknown>();
        const add = window.addEventListener;
        const remove = window.removeEventListener;
        window.addEventListener = function (this: Window, type: string, fn: unknown, opts?: unknown) {
          if (type === 'beforeunload') live.add(fn);
          return (add as (...a: unknown[]) => void).call(this, type, fn, opts);
        } as typeof window.addEventListener;
        window.removeEventListener = function (this: Window, type: string, fn: unknown, opts?: unknown) {
          if (type === 'beforeunload') live.delete(fn);
          return (remove as (...a: unknown[]) => void).call(this, type, fn, opts);
        } as typeof window.removeEventListener;
        (window as unknown as { unloadHandlers: () => number }).unloadHandlers = () => live.size;
      });
      const handlers = () => page.evaluate(() => (window as unknown as { unloadHandlers: () => number }).unloadHandlers());
      await page.goto(`${env.base}/projects/atlas`);
      await expect(page.getByRole('button', { name: 'Edit project' })).toBeVisible();
      expect(await handlers()).toBe(0);
      await page.getByRole('button', { name: 'Edit project' }).click();
      const focus = page.getByLabel('Current focus');
      const saved = await focus.inputValue();
      expect(await handlers()).toBe(0);
      await focus.fill('Not saved yet');
      await expect.poll(handlers).toBe(1);
      // Typing the saved value back leaves nothing unsaved.
      await focus.fill(saved);
      await expect.poll(handlers).toBe(0);
      await focus.fill('Not saved either');
      await expect.poll(handlers).toBe(1);
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Edit project' })).toBeVisible();
      await expect.poll(handlers).toBe(0);
    });

    await test.step('the ⋯ menu closes after Archive or Restore and when focus moves on past it', async () => {
      await page.goto(`${env.base}/projects/beacon`);
      const toggle = page.getByRole('button', { name: 'More actions', exact: true });
      const items = page.locator('.ui-menu-items');
      await toggle.click();
      await expect(items).toBeVisible();
      await expect(items.getByRole('link', { name: 'New document' })).toBeFocused();
      // Escape still closes it and returns focus to the button.
      await page.keyboard.press('Escape');
      await expect(items).toBeHidden();
      await expect(toggle).toBeFocused();

      // Tab past the last item closes it, and focus goes on.
      await toggle.click();
      await expect(items.getByRole('link', { name: 'New document' })).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(items.getByRole('button', { name: 'Archive project' })).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(items).toBeHidden();
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(await page.evaluate(() => !!document.activeElement?.closest('.ui-menu'))).toBe(false);

      // A click outside still closes it.
      await toggle.click();
      await expect(items).toBeVisible();
      await page.getByRole('heading', { name: 'Beacon', exact: true, level: 1 }).click();
      await expect(items).toBeHidden();

      // Archive closes it once done, and focus returns to the ⋯ button.
      await toggle.click();
      await items.getByRole('button', { name: 'Archive project' }).click();
      await expect(page.locator('.project-summary')).toContainText('Archived');
      await expect(items).toBeHidden();
      await expect(toggle).toBeFocused();
      // So does Restore.
      await toggle.click();
      await items.getByRole('button', { name: 'Restore project' }).click();
      await expect(page.locator('.project-summary')).not.toContainText('Archived');
      await expect(items).toBeHidden();
      await expect(toggle).toBeFocused();
    });

    await test.step('archived projects, the documents hub and project documents', async () => {
      await page.goto(`${env.base}/projects/old-site`);
      await expect(page.getByRole('heading', { name: 'Old site', exact: true, level: 1 })).toBeVisible();
      await expect(page.locator('.project-summary')).toContainText('Archived');
      // The documents of the old "Projects and documents" page stay under Documents.
      await page.goto(`${env.base}/documents`);
      await expect(page.getByRole('heading', { name: 'Documents', exact: true, level: 1 })).toBeVisible();
      await expect(page.getByRole('link', { name: /Export plan/ })).toBeVisible();
      await page.goto(`${env.base}/projects/${ids.atlas}`);
      await expect(page.getByText('A sample project.').first()).toBeVisible();
      await page.goto(`${env.base}/projects/${ids.beacon}/documents`);
      await expect(page.getByRole('heading', { name: /^Project documents/, level: 1 })).toBeVisible();
    });
  } finally {
    await env.close();
  }
});
