import { useEffect, useRef } from 'preact/hooks';
import { afterDelay, every } from './timers.ts';

const EVENT = 'workspace:live-invalidate';
const FALLBACK_MS = 60_000;
const MAX_RECONNECT_MS = 30_000;
const DEBOUNCE_MS = 250;

function invalidate(): void { window.dispatchEvent(new Event(EVENT)); }

/**
 * One owner stream per shell, not per screen. Invalidate on connect as well as on changes:
 * a disconnect misses no durable data because screens reread the owner API, not stream payloads.
 */
export function startOwnerLive(): () => void {
  let source: EventSource | undefined;
  let reconnect: (() => void) | undefined;
  let debounce: (() => void) | undefined;
  let delay = 1_000;
  let stopped = false;
  const available = () => !stopped && document.visibilityState !== 'hidden' && navigator.onLine !== false;
  const changed = () => {
    if (debounce !== undefined || !available()) return;
    debounce = afterDelay(() => { debounce = undefined; if (available()) invalidate(); }, DEBOUNCE_MS);
  };
  const disconnect = () => {
    source?.close();
    source = undefined;
    if (reconnect !== undefined) reconnect();
    reconnect = undefined;
  };
  const connect = () => {
    if (!available() || source || typeof EventSource === 'undefined') return;
    if (reconnect !== undefined) reconnect();
    reconnect = undefined;
    const stream = new EventSource('/api/owner/live');
    source = stream;
    stream.onopen = () => { delay = 1_000; changed(); };
    stream.addEventListener('invalidate', changed);
    stream.onerror = () => {
      if (source !== stream) return;
      disconnect();
      if (!available()) return;
      reconnect = afterDelay(connect, delay);
      delay = Math.min(MAX_RECONNECT_MS, delay * 2);
    };
  };
  const resume = () => {
    if (!available()) disconnect();
    else { changed(); connect(); }
  };
  document.addEventListener('visibilitychange', resume);
  window.addEventListener('focus', resume);
  window.addEventListener('online', resume);
  window.addEventListener('offline', resume);
  // The bounded backup also catches reader/transport telemetry that deliberately doesn't append to the audit journal.
  const fallback = every(changed, FALLBACK_MS);
  connect();
  return () => {
    stopped = true;
    disconnect();
    if (debounce !== undefined) debounce();
    fallback();
    document.removeEventListener('visibilitychange', resume);
    window.removeEventListener('focus', resume);
    window.removeEventListener('online', resume);
    window.removeEventListener('offline', resume);
  };
}

/** Subscribed data screens keep their current content on errors; disable while editing rev-keyed forms. */
export function useLiveRefresh(refresh: () => void, enabled = true): void {
  const latest = useRef(refresh);
  latest.current = refresh;
  useEffect(() => {
    if (!enabled) return;
    const onChange = () => latest.current();
    window.addEventListener(EVENT, onChange);
    return () => window.removeEventListener(EVENT, onChange);
  }, [enabled]);
}
