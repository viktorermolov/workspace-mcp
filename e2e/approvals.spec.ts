import path from 'node:path';
import { expect, test, pageLoaded } from './loaded.ts';
import { tx } from '../src/db/db.ts';
import { recordEvent } from '../src/domain/core.ts';
import { saveProject, saveRole, updateRules } from '../src/domain/entities.ts';
import { createReviewComment, replyReviewComment } from '../src/domain/reviews.ts';
import { call, connectAgent, makeOrchestrator, registerOwner, startService } from '../test/helpers/harness.ts';

test('Inbox keeps review threads, their drafts, legacy links and change links on one page (#370)', async ({ context, page }, info) => {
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

    const waiting = page.getByRole('region', { name: 'Waiting on agents' });
    const other = page.locator('#changes');
    const changeSummary = page.getByText('Checklist was updated.', { exact: true });
    const card = page.locator(`#${review.id}`);

    // The navigation's Inbox opens the one Inbox page (#448): the owner's open thread waits on agents, the change is under
    // Other changes. Home is the board since decision 0014; with no agents and no tasks it shows its empty state and no
    // Waiting for you card (that card's "Open inbox" link is covered in home-448 and board-0014).
    await page.goto(env.base);
    await expect(page.locator('main .home-empty')).toBeVisible();
    await expect(page.getByRole('region', { name: 'Your tasks' })).toHaveCount(0);
    await page.getByRole('region', { name: 'Needs you' }).getByRole('link', { name: 'Open inbox', exact: true }).click();
    await expect(page).toHaveURL(/\/inbox$/);
    await expect(page.getByRole('navigation', { name: 'Inbox views' })).toHaveCount(0);
    await expect(waiting.locator('.ui-section-count')).toHaveText('1');
    await expect(card).toHaveCount(0);
    await waiting.getByRole('button', { name: /what agents still have to answer/ }).click();
    await expect(card.getByText('Please clarify the checklist.')).toBeVisible();
    await expect(changeSummary).toHaveCount(0);
    // The Other changes section, as the old Home link to it opened.
    await page.goto(env.base);
    await page.goto(`${env.base}/inbox#changes`);
    await expect(other.getByRole('button', { name: '1 other change by agents since you last looked' })).toBeVisible();
    await other.getByRole('button', { name: /other change by agents/ }).click();
    await expect(changeSummary).toBeVisible();

    // A thread permalink opens its section, expanded. (Old Approvals and Reviews addresses are covered once,
    // in test/workspace-nav.test.ts, and the shell's redirect once, in navigation-365.spec.ts.)
    await page.goto(`${env.base}/inbox#${review.id}`);
    await expect(page.getByRole('heading', { name: 'Inbox', exact: true, level: 1 })).toBeVisible();
    await expect(card.getByText('Please clarify the checklist.')).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Review status' })).toHaveCount(0);
    const reviewTarget = card.getByRole('link', { name: 'Writer' });
    // #443: a comment on an instruction opens the role page, where the instruction is read and commented.
    await expect(reviewTarget).toHaveAttribute('href', `/roles/${role.id}`);
    if (phone) expect((await reviewTarget.boundingBox())?.height).toBeGreaterThanOrEqual(44);

    await page.goto(`${env.base}/inbox`);
    await waiting.getByRole('button', { name: /what agents still have to answer/ }).click();
    const reply = card.getByRole('textbox', { name: 'Reply' });
    await expect(reply).toHaveCount(0);
    await card.getByRole('button', { name: 'Reply', exact: true }).click();
    await expect(reply).toBeFocused();
    await expect(reply).toHaveCSS('font-size', '16px');
    await reply.fill('Checklist updated.');
    // The Inbox reloads after another action on the page; the open card keeps its draft meanwhile and after.
    let release!: () => void;
    let requested!: () => void;
    const delayed = new Promise<void>((resolve) => { release = resolve; });
    const requestedInbox = new Promise<void>((resolve) => { requested = resolve; });
    const inboxUrl = (url: URL) => url.pathname === '/api/owner/inbox';
    await page.route(inboxUrl, async (route) => {
      requested();
      await delayed;
      await route.continue();
    });
    try {
      page.once('dialog', (dialog) => void dialog.accept());
      await other.getByRole('button', { name: 'Mark all changes as seen' }).click();
      await requestedInbox;
      await expect(reply).toHaveValue('Checklist updated.');
    } finally {
      release();
    }
    await expect(other).toHaveCount(0);
    await expect(reply).toHaveValue('Checklist updated.');
    await page.unroute(inboxUrl);
    await card.getByRole('button', { name: 'Send reply', exact: true }).click();
    await expect(card.getByText('Checklist updated.')).toBeVisible();
    await card.getByRole('button', { name: 'Resolve' }).click();
    await expect(card).toHaveCount(0);
    await expect(page.getByText("Nothing is waiting for you. Agents' questions and replies to your comments will appear here.")).toBeVisible();

    await test.step('compact cards fit, actions are paired, and long comments can be expanded', async () => {
      const writer = { kind: 'agent' as const, memberId, role: 'writer' };
      const brief = createReviewComment(env.svc.db, actor, { target_type: 'role', target_id: role.id, field: 'instruction', body: 'Please check the sign-off list.' });
      const long = createReviewComment(env.svc.db, actor, { target_type: 'role', target_id: role.id, field: 'instruction', body: 'Line one.\nLine two.\nLine three.\nLine four.\nLine five.' });
      for (const c of [brief, long]) replyReviewComment(env.svc.db, writer, { id: c.id, body: 'Done.', status: 'answered' });
      await page.goto(env.base + '/inbox');
      await expect(page.getByRole('region', { name: 'Replies to your comments' }).locator('.ui-section-count')).toHaveText('2');
      const first = page.locator('#' + brief.id), second = page.locator('#' + long.id);
      for (const item of [first, second]) {
        await item.scrollIntoViewIfNeeded();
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

    // A resolved thread is kept on Resolved threads, and its permalink still opens it in Inbox.
    await page.getByRole('link', { name: 'Resolved threads', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Resolved threads', exact: true, level: 1 })).toBeVisible();
    await expect(page.locator('.review-card')).toHaveCount(3);
    await page.goto(`${env.base}/inbox#${review.id}`);
    await expect(page.getByRole('heading', { name: 'Linked thread' })).toBeVisible();
    await expect(card.getByText('resolved', { exact: true })).toBeVisible();
    await card.getByRole('button', { name: 'Reopen' }).click();
    // Reopened, the thread waits on agents again: its section opens for the permalink.
    await expect(waiting.locator('.ui-section-count')).toHaveText('1');
    await expect(card).toHaveCount(1);
    await expect(page.getByRole('heading', { name: 'Linked thread' })).toHaveCount(0);
    await expect(card.getByText('open', { exact: true })).toBeVisible();
    const targets = await page.locator('.inbox .review-card button, .inbox-summary').evaluateAll((nodes) =>
      nodes.map((el) => el.getBoundingClientRect().height));
    expect(targets.every((height) => height >= 44)).toBe(true);
    await pageLoaded(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    // Keep this in the same owner session: link testing does not register another passkey.
    saveProject(env.svc.db, actor, { name: 'Atlas' });
    const named = updateRules(env.svc.db, actor, { title: 'Atlas checklist', slug: 'atlas-checklist', project: 'atlas', text: 'Before the launch.' });
    // Only the owner or the orchestrator changes rules; without an orchestrator an agent is refused (#565).
    const { client } = await connectAgent(env, browser, 'Example platform');
    const writer = await makeOrchestrator(browser, 'Example platform', 'Wren');
    await call(client, 'update_rules', { id: named.id, rev: named.rev, text: 'Verify the launch checklist.', claimed_role: 'writer', agent: writer });
    const summary = 'Atlas checklist updated to version 2';
    // The Inbox no longer lists changes to rules and instructions (#503); Activity still does.
    await page.goto(env.base + '/inbox');
    // Wait for the loaded inbox (the reopened thread still waits on agents): on the loading screen the count is 0 anyway.
    await expect(waiting).toBeVisible();
    await expect(page.getByRole('link', { name: summary, exact: true })).toHaveCount(0);
    for (const path of ['/activity']) {
      await page.goto(env.base + path);
      const link = page.getByRole('link', { name: summary, exact: true });
      // #443: a rules set is read on its own page, /rules/:id (Reading is gone).
      await expect(link).toHaveAttribute('href', `/rules/${named.id}`);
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
      // The item's activity is in the task's "⋯" menu (#368); the page is the same.
      await page.getByRole('button', { name: 'More actions' }).click();
      await page.locator('#task-menu').getByRole('link', { name: 'Activity', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'History of one item' })).toBeVisible();
      const rows = page.locator('.log > li');
      await expect(rows).toHaveCount(50);
      await expect(rows.first()).toContainText('Synthetic comment 50');
      await expect(rows.first()).toContainText('bea on Synthetic platform as @writer');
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
      await expect(rows.nth(1)).toContainText('bea on Synthetic platform as @writer');
      await expect(rows.nth(1)).not.toContainText(/as @?writer.*as @?writer/);
    });
  } finally {
    await env.close();
  }
});
