import { createECDH, randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
import { expect, pageLoaded, test } from './loaded.ts';
import { registerOwner, startService } from '../test/helpers/harness.ts';

test('owner PWA opt-in is reversible and the live stream updates a second screen without reload', async ({ page, context }, info) => {
  const phone = info.project.name === 'phone';
  const screenshotDir = process.env.SCREENSHOT_DIR;
  if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });
  const shot = (name: string) => page.screenshot({
    path: screenshotDir ? join(screenshotDir, `owner-notifications-${phone ? '375' : '1280'}-${name}.png`) : info.outputPath(`notification-settings-${name}.png`),
    fullPage: false, scale: 'css',
  });
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 1280, height: 800 });
  const server = await startService({ adminChannel: false, jobs: false, env: { UI_DIR: resolve('dist/ui') } });
  try {
    const owner = (await registerOwner(server)).browser;
    // Synthetic browser subscription: no request to a push provider; only the real owner API and real
    // local service worker registration are exercised here. The server's outbound jobs are disabled.
    const keys = createECDH('prime256v1');
    const fake = {
      endpoint: 'https://fcm.googleapis.com/fcm/send/synthetic-e2e',
      expirationTime: null,
      keys: { p256dh: keys.generateKeys().toString('base64url'), auth: randomBytes(16).toString('base64url') },
    };
    await context.grantPermissions(['notifications'], { origin: server.base });
    await page.addInitScript((fixture) => {
      let subscription: PushSubscription | null = null;
      // Headless Chromium may hard-deny operating-system permission regardless of the context grant.
      // The simulated browser permission belongs to the same local PushManager fixture.
      let permission: NotificationPermission = 'default';
      Object.defineProperty(Notification, 'permission', { get: () => permission, configurable: true });
      const manager = {
        getSubscription: async () => subscription,
        subscribe: async (options: PushSubscriptionOptionsInit) => {
          if (options.userVisibleOnly !== true || (options.applicationServerKey as Uint8Array).byteLength !== 65) throw new Error('Unexpected subscription options');
          permission = 'granted';
          subscription = {
            endpoint: fixture.endpoint, toJSON: () => fixture,
            unsubscribe: async () => { subscription = null; return true; },
          } as unknown as PushSubscription;
          return subscription;
        },
      };
      if (!('PushManager' in window)) Object.defineProperty(window, 'PushManager', { value: class {} });
      Object.defineProperty(ServiceWorkerRegistration.prototype, 'pushManager', { get: () => manager, configurable: true });
    }, fake);
    await context.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: server.base })));

    await page.goto(server.base + '/settings');
    const panel = page.getByRole('region', { name: 'Notifications' });
    const enable = panel.getByRole('button', { name: 'Enable notifications on this device' });
    await expect(enable).toBeEnabled({ timeout: 15_000 });
    await pageLoaded(page);
    // Capture the full viewport as well as the changed controls below the settings destinations.
    await shot('top');
    await panel.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await expect(enable).toBeVisible();
    await shot('controls');
    const registered = await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      return { worker: registration.active?.scriptURL, caches: await caches.keys() };
    });
    expect(registered.worker).toBe(server.base + '/sw.js');
    expect(registered.caches).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    await enable.click();
    await expect(panel.getByText('Enabled on this device')).toBeVisible();
    const devices = await owner.json<{ devices: unknown[] }>('/api/owner/notifications');
    expect(devices.devices).toHaveLength(1);
    await panel.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await shot('enabled');
    await panel.getByRole('button', { name: 'Turn off on this device' }).click();
    await expect(enable).toBeEnabled();
    expect((await owner.json<{ devices: unknown[] }>('/api/owner/notifications')).devices).toHaveLength(0);

    await page.goto(server.base + '/inbox');
    await expect(page.getByRole('heading', { name: 'Inbox', exact: true, level: 1 })).toBeVisible();
    await pageLoaded(page);
    // Another session changes the workspace while the page is open. No page refresh or agent polling.
    await owner.json('/api/owner/tasks', { json: { title: 'Check release artifact', status: 'blocked', blocking_reason: 'Waiting for a result' } });
    await expect(page.getByRole('region', { name: /^Blocked tasks/ }).getByRole('link', { name: /Check release artifact/ })).toBeVisible({ timeout: 8_000 });
  } finally {
    await page.close();
    await server.close();
  }
});
