import path from 'node:path';
import { expect, test } from '@playwright/test';
import { tx } from '../src/db/db.ts';
import { recordEvent } from '../src/domain/core.ts';
import { saveProject, saveRole, updateRules } from '../src/domain/entities.ts';
import { createReviewComment } from '../src/domain/reviews.ts';
import { registerOwner, startService } from '../test/helpers/harness.ts';

test('Inbox preserves legacy review links and owner decisions across separate Reviews and Changes tabs', async ({ context, page }, info) => {
  const phone = info.project.name === 'phone';
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const env = await startService({ adminChannel: false, env: { UI_DIR: path.resolve('dist/ui') } });
  try {
    const { browser } = await registerOwner(env);
    const { member_id: memberId } = await browser.json<{ member_id: string }>('/api/owner/me');
    await context.addCookies([...browser.cookies].map(([name, value]) => ({ name, value, url: env.base })));
    const actor = { kind: 'owner' as const, memberId };
    const role = saveRole(env.svc.db, actor, { name: 'Writer', slug: 'writer', instruction: 'Use clear headings.' });
    const review = createReviewComment(env.svc.db, actor, {
      target_type: 'role', target_id: role.id, field: 'instruction', body: 'Please clarify the checklist.',
    });
    const change = tx(env.svc.db, () => recordEvent(env.svc.db, { kind: 'agent', memberId, role: 'writer' }, 'role', role.id, 'role.updated', 'Checklist was updated.'));

    const views = page.getByRole('navigation', { name: 'Inbox views' });
    const reviewsTab = views.getByRole('link', { name: 'Reviews', exact: true });
    const changesTab = views.getByRole('link', { name: 'Changes', exact: true });
    const changeSummary = page.getByText('Checklist was updated.', { exact: true });

    await page.goto(env.base);
    await page.getByRole('link', { name: /Pending reviews/ }).click();
    await expect(reviewsTab).toHaveAttribute('aria-current', 'page');
    await expect(page.getByText('Please clarify the checklist.')).toBeVisible();
    await expect(changeSummary).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Unreviewed changes' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Mark all reviewed' })).toHaveCount(0);
    await page.goBack();
    await page.getByRole('link', { name: /Unreviewed changes/ }).click();
    await expect(page).toHaveURL(/\/inbox\?tab=changes$/);
    await expect(changesTab).toHaveAttribute('aria-current', 'page');
    await expect(changeSummary).toBeVisible();
    await expect(page.getByText('Please clarify the checklist.')).toHaveCount(0);

    const changeFragment = `change-${change.id}`;
    // Approvals links from before the Inbox (#365) open the same item there.
    for (const [path, inbox] of [[`/changes?tab=feed#${changeFragment}`, `/inbox?tab=feed#${changeFragment}`], [`/changes#${changeFragment}`, `/inbox#${changeFragment}`]]) {
      await page.goto(env.base + path);
      await expect(page).toHaveURL(env.base + inbox);
      await expect(changesTab).toHaveAttribute('aria-current', 'page');
      await expect(page.locator(`#${changeFragment}`)).toContainText('Checklist was updated.');
    }

    await page.goto(`${env.base}/reviews?status=open#${review.id}`);
    await expect(page).toHaveURL(new RegExp(`/inbox\\?status=open#${review.id}$`));
    await expect(page.getByRole('heading', { name: 'Inbox', exact: true, level: 1 })).toBeVisible();
    const card = page.locator(`#${review.id}`);
    await expect(card.getByText('Please clarify the checklist.')).toBeVisible();
    const segments = page.getByRole('navigation', { name: 'Review status' });
    await expect(segments.getByRole('link', { name: 'Waiting', exact: true })).toHaveAccessibleDescription('1 item');
    expect(await segments.locator('.segment').evaluateAll((nodes) =>
      new Set(nodes.map((node) => node.getBoundingClientRect().y)).size)).toBe(1);
    if (phone) expect(await segments.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
    const reviewTarget = card.getByRole('link', { name: 'Writer' });
    await expect(reviewTarget).toHaveAttribute('href', `/read/role/${role.id}`);
    if (phone) expect((await reviewTarget.boundingBox())?.height).toBeGreaterThanOrEqual(44);

    const reply = card.getByRole('textbox', { name: 'Reply' });
    await expect(reply).toHaveCount(0);
    await card.getByRole('button', { name: 'Reply', exact: true }).click();
    await expect(reply).toBeFocused();
    await expect(reply).toHaveCSS('font-size', '16px');
    await reply.fill('Checklist updated.');
    let release!: () => void;
    let requested!: () => void;
    const delayed = new Promise<void>((resolve) => { release = resolve; });
    const requestedWaiting = new Promise<void>((resolve) => { requested = resolve; });
    const waitingUrl = (url: URL) => url.pathname === '/api/owner/reviews' && url.searchParams.get('status') === 'open,answered';
    await page.route(waitingUrl, async (route) => {
      requested();
      await delayed;
      await route.continue();
    });
    try {
      await page.getByRole('link', { name: 'Waiting' }).click();
      await requestedWaiting;
      await expect(reply).toHaveValue('Checklist updated.');
    } finally {
      release();
    }
    await expect(page.getByRole('region', { name: 'Reviews', exact: true })).toHaveAttribute('aria-busy', 'false');
    await expect(reply).toHaveValue('Checklist updated.');
    await page.unroute(waitingUrl);
    await card.getByRole('button', { name: 'Send reply', exact: true }).click();
    await expect(card.getByText('Checklist updated.')).toBeVisible();
    await card.getByRole('button', { name: 'Resolve' }).click();
    await expect(card).toHaveCount(0);
    await expect(segments.getByRole('link', { name: 'Waiting', exact: true })).toHaveAccessibleDescription('0 items');

    await expect(page.getByText('Nothing is waiting for your decision.')).toBeVisible();
    await expect(changeSummary).toHaveCount(0);
    await changesTab.click();
    await expect(page.getByRole('heading', { name: 'Unreviewed changes' })).toBeVisible();
    await expect(changeSummary).toBeVisible();
    await page.getByRole('button', { name: 'Mark all reviewed' }).click();
    await expect(page.getByText('Nothing new since your last review.')).toBeVisible();
    await reviewsTab.click();
    await expect(page.getByText('Nothing is waiting for your decision.')).toBeVisible();


    await test.step('compact cards fit, actions are paired, and long comments can be expanded', async () => {
      const another = saveRole(env.svc.db, actor, { name: 'Release reviewer', instruction: 'Check the sign-off list.' });
      const brief = createReviewComment(env.svc.db, actor, { target_type: 'role', target_id: another.id, field: 'instruction', body: 'Please check the sign-off list.' });
      const long = createReviewComment(env.svc.db, actor, { target_type: 'role', target_id: another.id, field: 'instruction', body: 'Line one.\nLine two.\nLine three.\nLine four.\nLine five.' });
      await page.goto(env.base + '/inbox');
      const first = page.locator('#' + brief.id), second = page.locator('#' + long.id);
      for (const item of [first, second]) {
        await expect(item).toBeInViewport({ ratio: 0.98 });
        const left = await item.getByRole('button', { name: 'Reply', exact: true }).boundingBox();
        const right = await item.getByRole('button', { name: 'Resolve', exact: true }).boundingBox();
        expect(Math.abs(left!.width - right!.width)).toBeLessThanOrEqual(1);
        expect(Math.min(left!.height, right!.height)).toBeGreaterThanOrEqual(44);
      }
      const toggle = second.getByRole('button', { name: 'Show more' });
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await toggle.click();
      await expect(second.getByRole('button', { name: 'Show less' })).toHaveAttribute('aria-expanded', 'true');
      await expect(second.locator('.review-body')).not.toHaveClass(/review-truncated/);
      await second.getByRole('button', { name: 'Resolve', exact: true }).click();
      await expect(second).toHaveCount(0);
      await first.getByRole('button', { name: 'Resolve', exact: true }).click();
      await expect(first).toHaveCount(0);
    });

    await page.goto(`${env.base}/inbox#${review.id}`);
    await expect(card.getByText('resolved', { exact: true })).toBeVisible();
    await card.getByRole('button', { name: 'Reopen' }).click();
    await expect(card.getByText('open', { exact: true })).toBeVisible();
    await reviewsTab.click();
    await expect(page).toHaveURL(/\/inbox$/);
    const targets = await page.locator('.approvals-tabs a, .approvals-filters a, .approvals .review-card button').evaluateAll((nodes) =>
      nodes.map((el) => el.getBoundingClientRect().height));
    expect(targets.every((height) => height >= 44)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    // Keep this in the same owner session: link testing does not register another passkey.
    saveProject(env.svc.db, actor, { name: 'Atlas' });
    const named = updateRules(env.svc.db, actor, { title: 'Atlas checklist', slug: 'atlas-checklist', project: 'atlas', text: 'Before the launch.' });
    const writer = { kind: 'agent' as const, memberId, role: 'writer' };
    updateRules(env.svc.db, writer, { id: named.id, rev: named.rev, text: 'Verify the launch checklist.' });
    const summary = 'Atlas checklist updated to version 2';
    for (const path of ['/inbox?tab=changes', '/log']) {
      await page.goto(env.base + path);
      const link = page.getByRole('link', { name: summary, exact: true });
      await expect(link).toHaveAttribute('href', `/read/rules/${named.id}`);
      await link.click();
      await expect(page.getByRole('heading', { name: 'Atlas checklist', exact: true })).toBeVisible();
      await expect(page.locator('.md').getByText('Verify the launch checklist.', { exact: true })).toBeVisible();
    }

    await test.step('item history starts newest and the next page contains only older events', async () => {
      const task = await browser.json<{ id: string }>('/api/owner/tasks', { json: { title: 'Event paging fixture' } });
      const agent = { kind: 'agent' as const, memberId, connectionName: 'Synthetic platform', role: 'writer', agent: 'bea' };
      tx(env.svc.db, () => {
        for (let n = 0; n <= 50; n++) recordEvent(env.svc.db, agent, 'task', task.id, 'task.commented', `Synthetic comment ${n}`);
        recordEvent(env.svc.db, agent, 'role', role.id, 'role.updated', 'Other fixture event');
      });
      await page.goto(`${env.base}/tasks/${task.id}`);
      await page.getByRole('link', { name: 'History', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'History of one item' })).toBeVisible();
      const rows = page.locator('.log > li');
      await expect(rows).toHaveCount(50);
      await expect(rows.first()).toContainText('Synthetic comment 50');
      await expect(rows.first()).toContainText('Synthetic platform: bea as @writer');
      await expect(rows.first()).not.toContainText(/as @?writer.*as @?writer/);
      await expect(rows.last()).toContainText('Synthetic comment 1');
      await expect(page.getByText('Other fixture event', { exact: true })).toHaveCount(0);
      await page.getByRole('button', { name: 'Show older' }).click();
      await expect(rows).toHaveCount(52);
      await expect(rows.nth(50)).toContainText('Synthetic comment 0');
      await expect(rows.last()).toContainText('Event paging fixture');
      await expect(page.getByRole('button', { name: 'Show older' })).toHaveCount(0);
      await page.getByRole('link', { name: 'Show all activity' }).click();
      await expect(rows.first()).toContainText('Other fixture event');
      await expect(rows.nth(1)).toContainText('Synthetic platform: bea as @writer');
      await expect(rows.nth(1)).not.toContainText(/as @?writer.*as @?writer/);
    });
  } finally {
    await env.close();
  }
});
