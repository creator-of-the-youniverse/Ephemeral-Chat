/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Web Push & Background Doorbell Notification Manager
 * Allows hosts to leave PrivaChat after sending an invite and receive a clickable
 * notification when their guest knocks on the door.
 */

export type PushAlertStatus =
  | 'idle'
  | 'enabling'
  | 'enabled'
  | 'denied'
  | 'unsupported'
  | 'ios-install-required';

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i++) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function uint8ArraysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function isIOSBrowserNotInstalled(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent.toLowerCase();
  const isIOS = /iphone|ipad|ipod/.test(ua);
  const isStandalone =
    window.matchMedia?.('(display-mode: standalone)').matches ||
    (navigator as unknown as { standalone?: boolean }).standalone === true;
  return isIOS && !isStandalone;
}

export function getInitialPushStatus(): PushAlertStatus {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return 'unsupported';
  }
  if (isIOSBrowserNotInstalled()) {
    return 'ios-install-required';
  }
  if (!('Notification' in window)) {
    return 'unsupported';
  }
  if (Notification.permission === 'denied') {
    return 'denied';
  }
  return 'idle';
}

async function getReadyServiceWorker(timeoutMs = 6000): Promise<ServiceWorkerRegistration | null> {
  if (!('serviceWorker' in navigator)) return null;

  try {
    let reg = await navigator.serviceWorker.getRegistration('/');
    if (!reg) {
      reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    }
    const readyPromise = navigator.serviceWorker.ready;
    const timeoutPromise = new Promise<ServiceWorkerRegistration | null>((resolve) => {
      setTimeout(() => resolve(reg || null), timeoutMs);
    });
    return await Promise.race([readyPromise, timeoutPromise]);
  } catch {
    return null;
  }
}

/**
 * Subscribe this host device to Web Push alerts for the given room.
 * - When `requestPermission` is false, silently attaches if permission was already granted.
 * - Automatically refreshes stale VAPID subscriptions if the server key rotated.
 */
export async function subscribeRoomToPush(
  roomId: string,
  token: string,
  requestPermission: boolean
): Promise<{ status: PushAlertStatus; mode?: 'push' | 'local'; error?: string }> {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return { status: 'unsupported' };
  }

  if (isIOSBrowserNotInstalled()) {
    return {
      status: 'ios-install-required',
      error: 'On iPhone/iPad, install PrivaChat to your Home Screen first to enable background doorbell notifications.',
    };
  }

  if (!('Notification' in window)) {
    return {
      status: 'unsupported',
      error: 'This browser does not support notifications.',
    };
  }

  let permission = Notification.permission;
  if (permission === 'default' && requestPermission) {
    try {
      permission = await Notification.requestPermission();
    } catch {
      return {
        status: 'denied',
        error: 'Unable to request notification permission.',
      };
    }
  }

  if (permission === 'denied') {
    return {
      status: 'denied',
      error: 'Notifications are blocked in your browser settings for this site.',
    };
  }

  if (permission !== 'granted') {
    return { status: 'idle' };
  }

  // Permission is granted! Now attempt full background Web Push registration via Service Worker
  if ('serviceWorker' in navigator && 'PushManager' in window) {
    try {
      const registration = await getReadyServiceWorker();
      if (registration && registration.pushManager) {
        const keyRes = await fetch('/api/push/vapid-public-key', {
          credentials: 'include',
        });
        if (keyRes.ok) {
          const { publicKey } = await keyRes.json();
          if (typeof publicKey === 'string' && publicKey.length > 0) {
            const appServerKey = urlBase64ToUint8Array(publicKey);
            let subscription = await registration.pushManager.getSubscription();

            // If an existing subscription uses an outdated VAPID key, rotate it cleanly
            if (subscription) {
              const existingKeyBuf = subscription.options?.applicationServerKey;
              if (existingKeyBuf) {
                const existingBytes = new Uint8Array(existingKeyBuf);
                if (!uint8ArraysEqual(existingBytes, appServerKey)) {
                  await subscription.unsubscribe().catch(() => {});
                  subscription = null;
                }
              }
            }

            if (!subscription) {
              subscription = await registration.pushManager.subscribe({
                userVisibleOnly: true,
                applicationServerKey: appServerKey,
              });
            }

            const subJson = subscription.toJSON();
            const registerRes = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/push-subscribe`, {
              method: 'POST',
              credentials: 'include',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
                'X-Requested-With': 'PrivaChat',
              },
              body: JSON.stringify({ subscription: subJson }),
            });

            if (registerRes.ok) {
              return { status: 'enabled', mode: 'push' };
            }
          }
        }
      }
    } catch (err) {
      // Fallback gracefully to local Service Worker / Notification alerts when Web Push is restricted
      console.warn('Web Push subscription fallback to local notifications:', err);
    }
  }

  return { status: 'enabled', mode: 'local' };
}

/**
 * Display a clickable knock notification if the host's tab/app is currently backgrounded.
 * Uses the same tag (`knock-${roomId}`) as server Web Push so the OS deduplicates automatically.
 */
export async function showLocalKnockNotification(roomId: string, guestName: string): Promise<void> {
  if (typeof window === 'undefined' || !('Notification' in window)) return;
  if (Notification.permission !== 'granted') return;
  if (typeof document !== 'undefined' && document.visibilityState === 'visible') return;

  const title = 'Knock on your PrivaChat door';
  const body = `${guestName} is waiting to enter your private room. Tap to open the door.`;
  const tag = `knock-${roomId}`;
  const targetUrl = `/chat/${encodeURIComponent(roomId)}`;

  try {
    if ('serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.getRegistration('/');
      if (reg && typeof reg.showNotification === 'function') {
        await reg.showNotification(title, {
          body,
          icon: '/pwa-192x192.png',
          badge: '/pwa-192x192.png',
          tag,
          requireInteraction: true,
          data: { url: targetUrl, roomId },
        });
        return;
      }
    }
  } catch {
    // Fallback to window Notification below
  }

  try {
    const notification = new Notification(title, {
      body,
      icon: '/pwa-192x192.png',
      tag,
      requireInteraction: true,
    });
    notification.onclick = () => {
      window.focus();
      notification.close();
    };
  } catch {
    // ignore
  }
}
