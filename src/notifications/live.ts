import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { DB } from '../db/db.ts';
import { onEvent } from '../domain/core.ts';

/** Owner UI invalidations only; no journal contents or task titles are sent over this channel. */
export const LIVE_STREAM_MAX_MS = 60_000;
const HEARTBEAT_MS = 15_000;
const MAX_STREAMS = 12;

export class OwnerLive {
  private readonly db: DB;
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly dirty = new Set<string>();
  private closed = false;

  constructor(db: DB) { this.db = db; }

  attach(): void {
    onEvent((db, event) => {
      if (db !== this.db || this.closed || event.action === 'task.read' || event.action === 'owner.visited') return;
      if (this.dirty.has(event.member_id)) return;
      this.dirty.add(event.member_id);
      // Domain writes are synchronous. A microtask executes after commit (or rollback); a harmless
      // extra invalidation after a rollback cannot expose uncommitted content.
      queueMicrotask(() => {
        this.dirty.delete(event.member_id);
        for (const notify of this.listeners.get(event.member_id) ?? []) notify();
      });
    });
  }

  open(c: Context, memberId: string): Response {
    const listeners = this.listeners.get(memberId) ?? new Set<() => void>();
    if (this.closed || listeners.size >= MAX_STREAMS) return c.json({ error: 'limit', message: 'Too many live tabs' }, 429, { 'retry-after': '30' });
    c.header('cache-control', 'no-store, no-transform');
    c.header('x-accel-buffering', 'no');
    // Periodic close reauthenticates through the normal owner session middleware. Suspended tabs
    // cannot accumulate an unbounded event queue: there is just a single dirty bit per stream.
    return streamSSE(c, async (stream) => {
      let changed = true, wake: (() => void) | undefined;
      const notify = () => { changed = true; wake?.(); };
      listeners.add(notify);
      this.listeners.set(memberId, listeners);
      stream.onAbort(() => wake?.());
      const end = Date.now() + LIVE_STREAM_MAX_MS;
      try {
        while (!stream.aborted && !this.closed && Date.now() < end) {
          if (changed) {
            changed = false;
            await stream.writeSSE({ event: 'invalidate', data: '{}' });
          }
          if (changed) continue;
          const remaining = Math.min(HEARTBEAT_MS, Math.max(0, end - Date.now()));
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => { wake = undefined; resolve(); }, remaining);
            wake = () => { clearTimeout(timer); wake = undefined; resolve(); };
            if (stream.aborted || this.closed || changed) wake();
          });
          if (!changed && !stream.aborted && !this.closed) await stream.writeSSE({ event: 'heartbeat', data: '{}' });
        }
      } finally {
        listeners.delete(notify);
        if (!listeners.size) this.listeners.delete(memberId);
      }
    });
  }

  close(): void {
    this.closed = true;
    for (const listeners of this.listeners.values()) for (const notify of listeners) notify();
  }
}
