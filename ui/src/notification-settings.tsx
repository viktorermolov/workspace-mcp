import { useEffect, useState } from 'preact/hooks';
import { api, del, enc } from './api.ts';
import { activeOwnerWorker, enableOwnerDevice, endpointHash, removeOwnerDevice, supportsPush, type NotificationState } from './notifications.ts';
import { Alert, Button, Time, useAction, useData } from './ui.tsx';

/** Per-device opt-in; the server reveals neither another browser's address nor its keys. */
export function NotificationSettings() {
  const state = useData(() => api<NotificationState>('/notifications'));
  const [supported] = useState(supportsPush);
  const [registration, setRegistration] = useState<ServiceWorkerRegistration | null>(null);
  const [subscription, setSubscription] = useState<PushSubscription | null>(null);
  const [hash, setHash] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [ready, setReady] = useState(false);
  const [permission, setPermission] = useState(() => supported ? Notification.permission : 'default');
  const act = useAction();
  const devices = state.data?.devices ?? [];
  const current = devices.find((d) => d.endpoint_hash === hash);
  const other = devices.filter((d) => d.id !== current?.id);

  const updateSubscription = async (sub: PushSubscription | null) => {
    setSubscription(sub);
    setHash(sub ? await endpointHash(sub.endpoint) : null);
    if (supported) setPermission(Notification.permission);
  };

  useEffect(() => {
    if (!supported) { setReady(true); return; }
    let active = true;
    activeOwnerWorker().then(async (reg) => {
      const sub = await reg.pushManager.getSubscription();
      const h = sub ? await endpointHash(sub.endpoint) : null;
      if (!active) return;
      setRegistration(reg);
      setSubscription(sub);
      setHash(h);
      setReady(true);
    }).catch(() => { if (active) { setError('Could not start notifications. Try reloading this page.'); setReady(true); } });
    return () => { active = false; };
  }, [supported]);

  const enable = () => void act.run(async () => {
    if (!registration || !state.data?.public_key) return;
    try { await updateSubscription(await enableOwnerDevice(registration, state.data.public_key, subscription)); }
    finally { setPermission(Notification.permission); }
    await state.reload();
  });
  const disable = () => void act.run(async () => {
    await removeOwnerDevice(current, subscription);
    await updateSubscription(null);
    await state.reload();
  });

  return (
    <section aria-labelledby="notification-settings-heading">
      <h2 id="notification-settings-heading">Notifications</h2>
      <p class="small muted">Get alerts for tasks that need your decision, blockers, reviews and delivery problems. Routine progress stays in the workspace. Lock-screen previews do not include task details.</p>
      {state.error && <Alert>{state.error}</Alert>}
      {error && <Alert>{error}</Alert>}
      {act.error && <Alert>{act.error}</Alert>}
      {!supported ? <Alert kind="info">On iPhone or iPad, add Workspace to the Home Screen and open it there. Other browsers need Web Push support and a secure connection.</Alert>
        : !ready || state.loading && !state.data ? <p class="small muted">Checking this device…</p>
        : current ? (
          <div>
            <p><strong>Enabled on this device</strong>{current.last_status === 'failed' ? ' · Last delivery failed' : current.last_status === 'retrying' ? ' · Waiting to retry' : ''}</p>
            {permission === 'denied' && <Alert kind="info">This browser is blocking delivery. Allow notifications in system settings or remove the device.</Alert>}
            <Button busy={act.busy} onClick={disable}>Turn off on this device</Button>
          </div>
        ) : permission === 'denied' ? <Alert kind="info">Notifications are blocked in this browser. Allow them in your browser or system settings, then reopen Workspace.</Alert> : (
          <Button kind="primary" busy={act.busy} disabled={!registration || !state.data?.public_key} onClick={enable}>Enable notifications on this device</Button>
        )}
      {other.length > 0 && (
        <div>
          <h3>Other devices</h3>
          <ul class="ui-list" aria-label="Other notification devices">{other.map((device) => (
            <li key={device.id} class="row">
              <span><strong>Device</strong> · Added <Time at={device.created_at} />{device.last_status === 'failed' && ' · Delivery failed'}</span>
              <Button kind="quiet" busy={act.busy} onClick={() => void act.run(async () => { await del(`/notifications/${enc(device.id)}`); await state.reload(); })}>Remove</Button>
            </li>
          ))}</ul>
        </div>
      )}
    </section>
  );
}
