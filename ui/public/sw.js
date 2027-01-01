/* Push only. No fetch handler or caching: authenticated pages and API data never enter Cache Storage. */
self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

const messages = {
  owner_task: 'A task needs your attention.',
  question: 'An agent needs your answer.',
  handoff: 'An agent sent you a result.',
  blocked: 'A task is blocked.',
  review: 'A task is ready for your review.',
  delivery_issue: 'A task could not be delivered.',
  review_reply: 'A review has an answer.',
};
function safePath(value) {
  // Even a malformed or compromised payload cannot direct the browser to another origin.
  return typeof value === 'string' && (/^\/tasks\/[A-Za-z0-9_-]+(?:#conversation)?$/.test(value) || /^\/inbox(?:#rc_[A-Za-z0-9_-]+)?$/.test(value)) ? value : '/inbox';
}
self.addEventListener('push', (event) => {
  let payload = {};
  try { payload = event.data?.json() ?? {}; } catch { /* generic alert */ }
  if (!payload || typeof payload !== 'object') payload = {};
  const path = safePath(payload.path);
  const body = typeof payload.kind === 'string' && Object.hasOwn(messages, payload.kind) ? messages[payload.kind] : 'Open Workspace for an update.';
  // The same task shares a notification tag, replacing stale/retried notifications. No private title,
  // project name, report, or blocked reason appears outside the authenticated interface.
  event.waitUntil(self.registration.showNotification('Workspace', {
    body, icon: '/icon-192.png', tag: `workspace:${path}`, data: { path },
  }));
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL(safePath(event.notification.data?.path), self.location.origin).href;
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = clients.find((client) => client.url === url);
    if (existing) return existing.focus();
    // Don't navigate a window that may have unsaved editing work.
    return self.clients.openWindow(url);
  })());
});
