import { expect, test, type Page, pageLoaded } from './loaded.ts';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { call, connectAgent, registerOwner, startService, type Browser, type TestEnv } from '../test/helpers/harness.ts';

const WHO = { claimed_role: 'writer', agent: 'ada' };

/** Example workspace: one project, a writer agent, and a task in every status, one of them created by the agent. */
async function seed(env: TestEnv, owner: Browser) {
  await owner.json('/api/owner/roles', { json: { name: 'Writer', slug: 'writer', instruction: 'Write launch copy.' } });
  await owner.json('/api/owner/roles', { json: { name: 'Editor', slug: 'editor', instruction: 'Edit launch copy.' } });
  await owner.json('/api/owner/projects', { json: { name: 'Atlas launch', slug: 'atlas' } });
  const { client } = await connectAgent(env, owner, 'Example platform');
  try {
    const { connections } = await owner.json<{ connections: { client_id: string; name: string }[] }>('/api/owner/connections');
    const platform = connections.find((c) => c.name === 'Example platform')!.client_id;
    await owner.json(`/api/owner/connections/${encodeURIComponent(platform)}/roles`, { json: { roles: ['writer'], confirm: true } });
    await owner.json('/api/owner/agents', { json: { name: 'Ada', platform, roles: ['writer'] } });
    const create = (json: Record<string, unknown>) => owner.json<{ id: string; rev: number }>('/api/owner/tasks', { json });
    const draft = await call<{ id: string }>(client, 'save_task', {
      title: 'Draft the announcement', description: 'Two short paragraphs.', role: 'writer', project: 'atlas', ...WHO,
    });
    await call(client, 'comment_task', { id: draft.id, body: 'First draft is in the description.', ...WHO });
    const headline = await create({ title: 'Write the headline', parent_id: draft.id, project: 'atlas', role: 'writer', due_date: '2026-12-12' });
    const dates = await create({ title: 'Choose the launch date', project: 'atlas', role: 'writer', status: 'in_progress', priority: 'urgent' });
    // A long conversation: the composer starts well below the start of the Conversation section.
    for (let n = 1; n <= 12; n++) {
      await call(client, 'comment_task', {
        id: dates.id,
        body: `Option ${n}: a weekday in the second week of the month works for the venue, the speakers and the press list, `
          + 'but the printer needs ten working days for the flyers, so the date has to be fixed before the end of this week.',
        ...WHO,
      });
    }
    const page = await create({ title: 'Publish the page', project: 'atlas', role: 'writer', status: 'blocked', blocking_reason: 'Needs the domain key' });
    const copy = await create({ title: 'Check the copy', role: 'editor', status: 'in_review', depends_on: [draft.id] });
    await create({ title: 'Collect quotes', project: 'atlas', role: 'writer', status: 'done', result: 'Quotes are in the shared document.' });
    await create({ title: 'Print flyers', project: 'atlas', status: 'cancelled' });
    const retired = await create({ title: 'Retired plan', project: 'atlas', role: 'writer' });
    await owner.json('/api/owner/archive', { json: { type: 'task', id: retired.id } });
    return { draft: draft.id, headline: headline.id, dates: dates.id, page: page.id, copy: copy.id };
  } finally {
    await client.close();
  }
}

const noSideScroll = async (page: Page) => {
  await pageLoaded(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
};
const groups = (page: Page) => page.locator('.task-group h2');
const row = (page: Page, title: string) => page.locator('.task-row').filter({ has: page.locator('.task-title', { hasText: title }) });

/** "New task": the header button on a computer, a 56 px "+" above the tab bar on a phone, on every state of the list. */
async function expectNewTask(page: Page, phone: boolean) {
  const fab = page.locator('nav.tabbar .tab-create');
  if (phone) {
    await expect(fab).toBeVisible();
    await expect(fab).toBeInViewport({ ratio: 1 });
    const box = (await fab.boundingBox())!;
    const tabbar = (await page.locator('nav.tabbar').boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.y).toBeGreaterThanOrEqual(tabbar.y);
        expect(box.y + box.height).toBeLessThanOrEqual(tabbar.y + tabbar.height);
    await expect(fab).toHaveAccessibleName('New task');
  } else {
    await expect(fab).toBeHidden();
    await expect(page.locator('.page-actions').getByRole('button', { name: 'New task' })).toBeVisible();
  }
}

async function capture(page: Page, name: string) {
  const shots = process.env.SCREENSHOT_DIR;
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((mode) => document.documentElement.setAttribute('data-theme', mode), theme);
    await page.screenshot({ path: join(shots, `368-${name}-${page.viewportSize()!.width}-${theme}.png`), fullPage: false });
  }
  await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
}

test('Tasks without modes: grouped list, filters, old addresses and the one-page task (#368)', async ({ page, context }, info) => {
  test.setTimeout(150_000);
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    const ids = await seed(env, owner);
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));
    const toggle = page.locator('.ui-filter-toggle');
    const filters = page.getByRole('group', { name: 'Task filters', includeHidden: true });
    const open = async () => {
      if (phone && (await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
    };
    const done = async () => {
      if (phone) await filters.getByRole('button', { name: 'Done', exact: true }).click();
    };
    const choose = async (name: string, option: string | { label: string }) => {
      await open();
      await filters.getByRole('combobox', { name, exact: true, includeHidden: true }).selectOption(option);
      await done();
    };

    await test.step('Open is the default and the list is grouped by status, with no views to switch', async () => {
      await page.goto(`${env.base}/tasks`);
      await expect(page.getByRole('heading', { name: 'Tasks', exact: true, level: 1 })).toBeVisible();
      await expect(groups(page)).toHaveText(['Blocked', 'In review', 'In progress', 'Open']);
      await expect(page.locator('.task-group .ui-section-count')).toHaveText(['1', '1', '1', '2']);
      await expect(filters.getByRole('combobox', { name: 'Status', exact: true, includeHidden: true })).toHaveValue('open');
      for (const gone of ['Task view', 'Task scope', 'Kanban statuses']) await expect(page.getByRole('group', { name: gone })).toHaveCount(0);
      for (const gone of ['Kanban', 'Dependencies', 'List', 'Mine', 'All']) await expect(page.getByRole('button', { name: gone, exact: true })).toHaveCount(0);
      await expect(row(page, 'Collect quotes')).toHaveCount(0);
      await expect(row(page, 'Print flyers')).toHaveCount(0);
      await expect(row(page, 'Retired plan')).toHaveCount(0);

      // Row content (spec 3.5): project and status; who it is assigned to and who created it; waits and blocks.
      const draft = row(page, 'Draft the announcement');
      await expect(draft).toContainText(/Atlas launch\s*·\s*Open/);
      await expect(draft).toContainText(/Assigned to Ada\s*·\s*created by Ada/);
      await expect(row(page, 'Choose the launch date').locator('.task-priority')).toHaveText(/urgent/i);
      await expect(row(page, 'Publish the page')).toContainText('Blocked: Needs the domain key');
      await expect(row(page, 'Check the copy')).toContainText('Waits for: Draft the announcement');
      await expect(row(page, 'Check the copy')).toContainText('No agent assigned');
      // A subtask is indented under its parent in the same group, with its due date.
      const headline = row(page, 'Write the headline');
      await expect(headline).toHaveClass(/\bdepth-1\b/);
      await expect(headline).toContainText('due 12 Dec');
      await expect(page.locator('.task-group.state-open .task-title')).toHaveText(['Draft the announcement', 'Write the headline']);
      const indent = async (title: string) => (await row(page, title).locator('.task-title').boundingBox())!.x;
      expect(await indent('Write the headline')).toBeGreaterThan(await indent('Draft the announcement'));

      // "New task" is the header button on a computer and a 56 px "+" above the tab bar on a phone.
      const fab = page.locator('nav.tabbar .tab-create');
      if (phone) {
        await expect(fab).toBeVisible();
        const box = (await fab.boundingBox())!;
        const tabbar = (await page.locator('nav.tabbar').boundingBox())!;
        expect(box.width).toBeGreaterThanOrEqual(44);
        expect(box.y).toBeGreaterThanOrEqual(tabbar.y);
        expect(box.y + box.height).toBeLessThanOrEqual(tabbar.y + tabbar.height);
        await expect(page.locator('.page-actions').getByRole('button', { name: 'New task' })).toBeHidden();
        await expect(toggle).toHaveText('Filters');
        await expect(filters).toBeHidden();
      } else {
        await expect(fab).toBeHidden();
        await expect(page.locator('.page-actions').getByRole('button', { name: 'New task' })).toBeVisible();
        await expect(toggle).toBeHidden();
        await expect(filters).toBeVisible();
        // One row of plain filters at 1280.
        const tops = await filters.locator('select, label').evaluateAll((els) => [...new Set(els.map((el) => Math.round(el.getBoundingClientRect().top)))]);
        expect(tops).toHaveLength(1);
      }
      await noSideScroll(page);
      await capture(page, 'list');
    });

    await test.step('each filter has its plain options, and filters narrow the list without changing its layout', async () => {
      await open();
      await expect(filters.getByRole('combobox', { name: 'Status', exact: true, includeHidden: true }).locator('option')).toHaveText(
        ['Open (5)', 'Blocked (1)', 'In review (1)', 'In progress (1)', 'Done (1)', 'Cancelled (1)', 'All statuses (7)'],
      );
      await expect(filters.getByRole('combobox', { name: 'Project', exact: true, includeHidden: true }).locator('option')).toHaveText(['All projects', 'Atlas launch', 'No project']);
      await expect(filters.getByRole('combobox', { name: 'Assigned to', exact: true, includeHidden: true }).locator('option')).toHaveText(['Anyone', 'Ada', 'No agent']);
      await expect(filters.getByRole('combobox', { name: 'Role', exact: true, includeHidden: true }).locator('option')).toHaveText(['Any role', 'Editor', 'Writer', 'No role']);
      await expect(filters.getByRole('combobox', { name: 'Created by', exact: true, includeHidden: true }).locator('option')).toHaveText(['Anyone', 'You', 'Any agent', 'Ada']);
      await expect(filters.getByRole('checkbox', { name: 'Show archived' })).not.toBeChecked();
      await expect(filters.getByRole('button', { name: 'Clear filters' })).toHaveCount(0);
      if (phone) {
        // The sheet sits above the tab bar and its controls are full width, 44 px or taller.
        const sheet = (await filters.boundingBox())!;
        const tabbar = (await page.locator('nav.tabbar').boundingBox())!;
        expect(sheet.y + sheet.height).toBeLessThanOrEqual(tabbar.y + 1);
        for (const select of await filters.locator('select').all()) {
          const box = (await select.boundingBox())!;
          expect(box.height).toBeGreaterThanOrEqual(44);
          expect(box.width).toBeGreaterThanOrEqual(300);
          await expect(select).toHaveCSS('font-size', '16px');
        }
        await capture(page, 'filters');
      }
      await done();

      await choose('Created by', 'agents');
      await expect(page).toHaveURL(`${env.base}/tasks?from=agents`);
      await expect(groups(page)).toHaveText(['Open']);
      await expect(page.locator('.task-title')).toHaveText(['Draft the announcement']);
      await choose('Created by', 'me');
      await expect(page).toHaveURL(`${env.base}/tasks?from=me`);
      await expect(row(page, 'Draft the announcement')).toHaveCount(0);
      await expect(row(page, 'Publish the page')).toBeVisible();
      await choose('Created by', '');

      await choose('Project', '-');
      await expect(page).toHaveURL(`${env.base}/tasks?project=-`);
      await expect(page.locator('.task-title')).toHaveText(['Check the copy']);
      await choose('Assigned to', '-');
      await choose('Role', 'editor');
      await expect(page).toHaveURL(`${env.base}/tasks?project=-&role=editor&agent=-`);
      await expect(page.locator('.task-title')).toHaveText(['Check the copy']);
      if (phone) {
        // Active filters show as removable chips under the header, and the button counts them.
        await expect(toggle).toHaveText('Filters (3)');
        const chips = page.getByRole('list', { name: 'Active filters' });
        await expect(chips.getByRole('button')).toHaveText([/Project: No project/, /Assigned to: No agent/, /Role: Editor/]);
        await chips.getByRole('button', { name: 'Remove filter Role: Editor' }).click();
        await expect(page).toHaveURL(`${env.base}/tasks?project=-&agent=-`);
        // The pressed chip is gone; focus moves to the chip before it, not to the page.
        await expect(chips.getByRole('button', { name: 'Remove filter Assigned to: No agent' })).toBeFocused();
        await expect(toggle).toHaveText('Filters (2)');
        await noSideScroll(page);
        await capture(page, 'chips');
      } else {
        await expect(page.getByRole('list', { name: 'Active filters' })).toBeHidden();
        await choose('Role', '');
      }
      await open();
      await filters.getByRole('button', { name: 'Clear filters' }).click();
      await expect(page).toHaveURL(`${env.base}/tasks`);
      await expect(groups(page)).toHaveText(['Blocked', 'In review', 'In progress', 'Open']);
      // "Clear filters" is gone; focus moves to the first filter, which on a phone is inside the sheet that is
      // still open, not the Filters button behind it (#473).
      await expect(filters.getByRole('combobox', { name: 'Status', exact: true })).toBeFocused();
      if (phone) {
        await expect(toggle).toHaveText('Filters');
        await done();
        // Removing the first chip focuses the chip that takes its place; removing the last focuses the Filters button.
        await choose('Project', '-');
        await choose('Role', 'editor');
        const chips = page.getByRole('list', { name: 'Active filters' });
        await chips.getByRole('button', { name: 'Remove filter Project: No project' }).click();
        await expect(page).toHaveURL(`${env.base}/tasks?role=editor`);
        await expect(chips.getByRole('button', { name: 'Remove filter Role: Editor' })).toBeFocused();
        await page.keyboard.press('Enter');
        await expect(page).toHaveURL(`${env.base}/tasks`);
        await expect(chips).toHaveCount(0);
        await expect(toggle).toBeFocused();
      }

      await choose('Status', 'done');
      await expect(page).toHaveURL(`${env.base}/tasks?status=done`);
      await expect(groups(page)).toHaveText(['Done']);
      await choose('Status', 'all');
      await expect(groups(page)).toHaveText(['Blocked', 'In review', 'In progress', 'Open', 'Done', 'Cancelled']);
      // A cancelled task's title is struck through (spec 4.4); other titles are not.
      await expect(row(page, 'Print flyers').locator('.task-title')).toHaveCSS('text-decoration-line', 'line-through');
      await expect(row(page, 'Collect quotes').locator('.task-title')).toHaveCSS('text-decoration-line', 'none');
      await expect(row(page, 'Draft the announcement').locator('.task-title')).toHaveCSS('text-decoration-line', 'none');
      await open();
      await filters.getByRole('checkbox', { name: 'Show archived' }).check();
      await done();
      await expect(page).toHaveURL(`${env.base}/tasks?status=all&archived=1`);
      await expect(row(page, 'Retired plan')).toContainText('Archived');
      await choose('Status', 'cancelled');
      await choose('Project', '-');
      await expect(page.getByText('No tasks match these filters.')).toBeVisible();
      await expectNewTask(page, phone);
      await page.locator('.task-empty').getByRole('button', { name: 'Clear filters' }).click();
      await expect(page).toHaveURL(`${env.base}/tasks`);
      await expect(groups(page)).toHaveText(['Blocked', 'In review', 'In progress', 'Open']);
      if (phone) await expect(toggle).toBeFocused();
      else await expect(filters.getByRole('combobox', { name: 'Status', exact: true })).toBeFocused();
    });

    await test.step('the old Kanban address shows every status, and the old checklist tab opens its section', async () => {
      // The address mapping itself is covered once, in test/workspace-nav.test.ts.
      await page.goto(`${env.base}/tasks?view=kanban`);
      await expect(groups(page)).toHaveText(['Blocked', 'In review', 'In progress', 'Open', 'Done', 'Cancelled']);
      await page.goto(`${env.base}/tasks/${ids.draft}?tab=checklist`);
      await expect(page.getByRole('region', { name: 'Checklist' })).toBeInViewport();
    });

    await test.step('a task is one page: facts with inline status, sections, then the conversation and composer', async () => {
      await page.goto(`${env.base}/tasks`);
      await row(page, 'Draft the announcement').getByRole('link').click();
      await expect(page).toHaveURL(`${env.base}/tasks/${ids.draft}`);
      await expect(page.getByRole('heading', { name: 'Draft the announcement', level: 1 })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Back to Tasks', exact: true })).toBeVisible();
      await expect(page.getByRole('navigation', { name: 'Task view' })).toHaveCount(0);
      await expect(page.locator('.task-detail-summary .status-pill')).toHaveText('Open');
      const facts = page.getByRole('complementary', { name: 'Facts' });
      // Spec 3.6 order; Reviewer, Claimed by and Due show only when set.
      const terms = (await facts.locator('dt').allTextContents()).filter((t) => !['Reviewer', 'Picked up by', 'Due'].includes(t));
      expect(terms).toEqual(['Status', 'Project', 'Role', 'Assigned to', 'Created by', 'Priority', 'Created', 'Updated']);
      await expect(facts.locator('div').filter({ hasText: /^Created by/ }).locator('dd')).toContainText('Ada as @writer');
      const main = page.locator('.task-main');
      await expect(main.locator(':scope > .ui-section > .ui-section-head h2')).toHaveText(['Description', 'Conversation', 'Checklist', 'Dependencies']);
      // The conversation follows the description (#505); its composer is the last thing in it.
      await expect(main.locator(':scope > .ui-section').nth(1)).toHaveAttribute('id', 'conversation');
      const conversation = page.getByRole('region', { name: 'Conversation' });
      await expect(conversation.locator('form')).toBeVisible();
      expect(await conversation.evaluate((el) => el.lastElementChild?.tagName)).toBe('FORM');
      // The checklist holds the subtask; the dependencies list what this task blocks.
      await expect(page.getByRole('region', { name: 'Checklist' }).getByRole('link', { name: 'Write the headline' })).toBeVisible();
      const blocks = page.locator('.task-relations').filter({ has: page.getByRole('heading', { name: 'Blocks', exact: true }) });
      await expect(blocks.getByRole('link', { name: 'Check the copy' })).toHaveAttribute('href', `/tasks/${ids.copy}`);

      const factsBox = (await facts.boundingBox())!;
      const description = (await page.getByRole('region', { name: 'Description' }).boundingBox())!;
      if (phone) {
        // 375: facts first, folded to Status, Project and Assigned to.
        expect(factsBox.y).toBeLessThan(description.y);
        await expect(facts.getByText('Created by', { exact: true })).toBeHidden();
        await expect(facts.getByRole('button', { name: 'More details' })).toBeVisible();
      } else {
        // 1280: content on the left, facts on the right.
        expect(factsBox.x).toBeGreaterThan(description.x + description.width - 1);
        await expect(facts.getByText('Created by', { exact: true })).toBeVisible();
      }
      await noSideScroll(page);
      await capture(page, 'task');

      // Status changes in place; Blocked asks why first.
      const status = facts.getByRole('combobox', { name: 'Status', exact: true });
      await status.selectOption('in_progress');
      await expect(page.locator('.task-detail-summary .status-pill')).toHaveText('In progress');
      await status.selectOption('blocked');
      await expect(facts.getByLabel('Why is it blocked?')).toBeFocused();
      await facts.getByLabel('Why is it blocked?').fill('Waiting for the final date');
      await facts.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(page.locator('.task-detail-summary .status-pill')).toHaveText('Blocked');
      await expect(page.getByText('Blocked: Waiting for the final date')).toBeVisible();
      await status.selectOption('open');
      await expect(page.locator('.task-detail-summary .status-pill')).toHaveText('Open');

      // Edit opens the form as a section of the same page; Cancel returns to reading.
      await page.getByRole('button', { name: 'Edit', exact: true }).click();
      await expect(page.getByRole('region', { name: 'Edit task' }).getByLabel('Title')).toHaveValue('Draft the announcement');
      // The Edit button is gone while the form is open; focus moves into the form.
      await expect(page.getByRole('region', { name: 'Edit task' }).getByLabel('Title')).toBeFocused();
      await expect(conversation).toBeVisible();
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(page.getByRole('region', { name: 'Edit task' })).toHaveCount(0);
      // "Change dependencies" opens the same form with focus on Depends on.
      await page.getByRole('button', { name: 'Change dependencies' }).click();
      const dependsOn = page.getByRole('region', { name: 'Edit task' }).getByLabel('Depends on');
      await expect(dependsOn).toBeFocused();
      await expect(dependsOn).toBeInViewport();
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(page.getByRole('region', { name: 'Edit task' })).toHaveCount(0);

      // The "⋯" menu: Archive task, Version history and Activity; Escape closes it.
      const more = page.getByRole('button', { name: 'More actions' });
      await more.click();
      await expect(more).toHaveAttribute('aria-expanded', 'true');
      const menu = page.locator('#task-menu');
      await expect(menu.getByRole('button', { name: 'Archive task' })).toBeVisible();
      await expect(menu.getByRole('link', { name: 'Version history' })).toHaveAttribute('href', `/history/task/${ids.draft}`);
      await expect(menu.getByRole('link', { name: 'Activity' })).toHaveAttribute('href', `/activity?entity_type=task&entity_id=${ids.draft}`);
      // The menu moves focus to its first item and starts listening for Escape in an effect that runs after the
      // next paint, so the items can be visible before Escape works: wait for that focus before pressing it.
      await expect(menu.getByRole('button', { name: 'Archive task' })).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();
      await expect(more).toBeFocused();
    });

    await test.step('#conversation scrolls to the composer, with the newest comment above it, and focuses it', async () => {
      // A task with a long conversation: the composer is far below the start of the Conversation section.
      await page.goto(`${env.base}/tasks/${ids.dates}#conversation`);
      const long = page.getByRole('region', { name: 'Conversation' });
      const latest = long.locator('.comments > li').last();
      await expect(latest).toContainText('Option 12:');
      const box = page.getByRole('textbox', { name: 'Add a comment' });
      await expect(box).toBeFocused();
      await expect(box).toBeInViewport({ ratio: 1 });
      await expect(long.getByRole('button', { name: 'Comment', exact: true })).toBeInViewport({ ratio: 1 });
      await expect(latest).toBeInViewport();
      // The conversation's heading has scrolled away: the page went to the composer, not to the section start.
      await expect(long.getByRole('heading', { name: 'Conversation' })).not.toBeInViewport();
      if (phone) {
        // Not hidden behind the tab bar.
        const tabbar = (await page.locator('nav.tabbar').boundingBox())!;
        await expect.poll(async () => {
          const b = (await long.locator('form').boundingBox())!;
          return b.y + b.height;
        }).toBeLessThanOrEqual(tabbar.y);
      }
      await capture(page, 'conversation-long');

      await page.goto(`${env.base}/tasks/${ids.draft}#conversation`);
      const composer = page.getByRole('textbox', { name: 'Add a comment' });
      await expect(composer).toBeFocused();
      await expect(composer).toBeInViewport();
      const conversation = page.getByRole('region', { name: 'Conversation' });
      await expect(conversation).toContainText('First draft is in the description.');
      await expect(conversation).toContainText('Ada · Example platform as @writer');
      await composer.fill('Looks good. Keep it short.');
      await conversation.getByRole('button', { name: 'Comment', exact: true }).click();
      await expect(conversation.locator('.comments > li').last()).toContainText('Looks good. Keep it short.');
      await expect(conversation.locator('.comments > li').last()).toContainText('You');
      await noSideScroll(page);
      await capture(page, 'conversation');
    });
  } finally {
    await env.close();
  }
});

test('the phone "+" is on the empty Tasks page, and leads to a new task (#368)', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(env)).browser;
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: env.base })));
    await page.goto(`${env.base}/tasks`);
    await expect(page.getByText('No tasks yet. Tasks you or a connected agent create appear here.')).toBeVisible();
    await expect(page.locator('.task-empty').getByRole('button', { name: 'New task' })).toBeVisible();
    await expectNewTask(page, phone);
    await capture(page, 'empty');
    if (phone) await page.locator('nav.tabbar .tab-create').click();
    else await page.locator('.page-actions').getByRole('button', { name: 'New task' }).click();
    await expect(page).toHaveURL(`${env.base}/tasks/new`);
    await expect(page.getByRole('heading', { name: 'New task', level: 1 })).toBeVisible();
  } finally {
    await env.close();
  }
});
