/**
 * The Inbox badge counts what the server says needs the owner (redesign spec 2.5). A screen that changes
 * that (marking a task as read, commenting, resolving a thread) announces it, and the shell asks the
 * server for the count again.
 */
const EVENT = 'workspace:inbox-changed';

export function inboxChanged(): void {
  window.dispatchEvent(new Event(EVENT));
}

export function onInboxChanged(fn: () => void): () => void {
  window.addEventListener(EVENT, fn);
  return () => window.removeEventListener(EVENT, fn);
}
