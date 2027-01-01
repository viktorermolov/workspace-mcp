import { api, del, post } from './api.ts';
import { afterDelay } from './timers.ts';

export interface NotificationDevice {
  id: string;
  endpoint_hash: string;
  created_at: string;
  last_status: string | null;
}

export interface NotificationState {
  public_key: string | null;
  devices: NotificationDevice[];
}

export function canRegisterWorker(): boolean {
  return window.isSecureContext && 'serviceWorker' in navigator;
}

export function supportsPush(): boolean {
  return canRegisterWorker() && 'PushManager' in window && 'Notification' in window;
}

/** Register the push-only worker (no fetch handler, no private cache). No permission is requested here. */
export async function registerOwnerWorker(): Promise<ServiceWorkerRegistration | null> {
  if (!canRegisterWorker()) return null;
  return navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' });
}

export async function activeOwnerWorker(): Promise<ServiceWorkerRegistration> {
  const registration = await registerOwnerWorker();
  if (!registration) throw new Error('This browser does not support service workers.');
  if (registration.active) return registration;
  // A failed worker installation must not leave Settings spinning forever.
  let timer: (() => void) | undefined;
  try {
    return await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<never>((_resolve, reject) => {
        timer = afterDelay(() => reject(new Error('Could not start notifications. Try again.')), 8_000);
      }),
    ]);
  } finally {
    if (timer !== undefined) timer();
  }
}

export function vapidBytes(key: string): Uint8Array<ArrayBuffer> {
  const bytes = atob(key.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - key.length % 4) % 4));
  return Uint8Array.from(bytes, (b) => b.charCodeAt(0));
}

export async function endpointHash(endpoint: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint));
  return [...new Uint8Array(digest)].map((v) => v.toString(16).padStart(2, '0')).join('');
}

export async function enableOwnerDevice(registration: ServiceWorkerRegistration, key: string, existing: PushSubscription | null): Promise<PushSubscription> {
  // Called in the user's click, before an awaited HTTP request; this allows browsers that require
  // a user gesture (including a Home Screen web app on iOS) to display their permission prompt.
  const subscription = existing ?? await registration.pushManager.subscribe({
    userVisibleOnly: true, applicationServerKey: vapidBytes(key),
  });
  try {
    await post('/notifications', subscription.toJSON());
    return subscription;
  } catch (e) {
    if (!existing) await subscription.unsubscribe().catch(() => undefined);
    throw e;
  }
}

export async function removeOwnerDevice(device: NotificationDevice | undefined, subscription: PushSubscription | null): Promise<void> {
  if (device) await del(`/notifications/${encodeURIComponent(device.id)}`);
  if (subscription) await subscription.unsubscribe();
}

/** Explicit sign-out also stops this device's opt-in. Other registered devices are unaffected. */
export async function endOwnerDevice(): Promise<void> {
  if (!supportsPush()) return;
  const registration = await navigator.serviceWorker.getRegistration('/');
  const subscription = await registration?.pushManager.getSubscription();
  if (!subscription) return;
  try {
    const [state, hash] = await Promise.all([api<NotificationState>('/notifications'), endpointHash(subscription.endpoint)]);
    const device = state.devices.find((d) => d.endpoint_hash === hash);
    if (device) await del(`/notifications/${encodeURIComponent(device.id)}`);
  } finally {
    await subscription.unsubscribe();
  }
}
