import path from 'node:path';
import { expect, test } from '@playwright/test';
import { tx } from '../src/db/db.ts';
import { recordEvent } from '../src/domain/core.ts';
import { saveRole } from '../src/domain/entities.ts';
import { createReviewComment } from '../src/domain/reviews.ts';
import { registerOwner, startService } from '../test/helpers/harness.ts';

test('Approvals preserves legacy review links and owner decisions across Inbox and Feed', async ({ context, page }) => {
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
    tx(env.svc.db, () => recordEvent(env.svc.db, { kind: 'agent', memberId, role: 'writer' }, 'role', role.id, 'role.updated', 'Checklist was updated.'));

    await page.goto(`${env.base}/reviews?status=open#${review.id}`);
    await expect(page).toHaveURL(new RegExp(`/changes\\?status=open#${review.id}$`));
    await expect(page.getByRole('heading', { name: 'Approvals' })).toBeVisible();
    const card = page.locator(`#${review.id}`);
    await expect(card.getByText('Please clarify the checklist.')).toBeVisible();
    await expect(card.getByRole('link', { name: 'Open role' })).toHaveAttribute('href', `/read/role/${role.id}`);

    const reply = card.getByRole('textbox', { name: 'Reply' });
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
    await card.getByRole('button', { name: 'Reply' }).click();
    await expect(card.getByText('Checklist updated.')).toBeVisible();
    await card.getByRole('button', { name: 'Resolve' }).click();
    await expect(card).toHaveCount(0);

    await page.getByRole('link', { name: 'Feed', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Changes feed' })).toBeVisible();
    await expect(page.getByText('Checklist was updated.')).toBeVisible();
    await page.getByRole('button', { name: 'Mark all reviewed' }).click();
    await expect(page.getByText('Nothing new since your last review.')).toBeVisible();
    await page.getByRole('link', { name: 'Inbox', exact: true }).click();
    await expect(page.getByText('Nothing needs a decision.')).toBeVisible();

    await page.goto(`${env.base}/changes#${review.id}`);
    await expect(card.getByText('resolved', { exact: true })).toBeVisible();
    await card.getByRole('button', { name: 'Reopen' }).click();
    await expect(card.getByText('open', { exact: true })).toBeVisible();
    const targets = await page.locator('.approvals-tabs a, .approvals-filters a, .approvals .review-card button').evaluateAll((nodes) =>
      nodes.map((el) => el.getBoundingClientRect().height));
    expect(targets.every((height) => height >= 44)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  } finally {
    await env.close();
  }
});
