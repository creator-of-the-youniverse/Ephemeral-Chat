// PrivaChat Service Worker Push & Notification Click Handler
// Imported by both the Vite dev service worker and the production Workbox service worker.

function getSafeRoomUrl(rawUrl, roomId) {
  if (typeof rawUrl === 'string' && rawUrl.startsWith('/') && !rawUrl.startsWith('//')) {
    return rawUrl;
  }
  if (typeof roomId === 'string' && /^[a-zA-Z0-9_-]{4,64}$/.test(roomId)) {
    return '/chat/' + encodeURIComponent(roomId);
  }
  return '/';
}

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    if (event.data) {
      payload = event.data.json();
    }
  } catch {
    try {
      payload = { body: event.data ? event.data.text() : '' };
    } catch {
      payload = {};
    }
  }

  const roomId = typeof payload.roomId === 'string' ? payload.roomId : '';
  const targetUrl = getSafeRoomUrl(payload.url, roomId);
  const title = typeof payload.title === 'string' && payload.title.trim()
    ? payload.title.trim()
    : 'Someone is knocking on your PrivaChat door';
  const body = typeof payload.body === 'string' && payload.body.trim()
    ? payload.body.trim()
    : 'Tap to return to your private room and let them in.';
  const tag = typeof payload.tag === 'string' && payload.tag.trim()
    ? payload.tag.trim()
    : (roomId ? 'knock-' + roomId : 'privachat-knock');

  const notificationOptions = {
    body,
    icon: '/pwa-192x192.png',
    badge: '/pwa-192x192.png',
    tag,
    renotify: true,
    requireInteraction: true,
    vibrate: [200, 100, 200, 100, 200],
    data: {
      url: targetUrl,
      roomId,
    },
    actions: [
      {
        action: 'open',
        title: 'Open Room',
      },
    ],
  };

  event.waitUntil(self.registration.showNotification(title, notificationOptions));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const data = (event.notification && event.notification.data) || {};
  const roomId = typeof data.roomId === 'string' ? data.roomId : '';
  const targetPath = getSafeRoomUrl(data.url, roomId);
  const targetFullUrl = new URL(targetPath, self.location.origin).href;

  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((windowClients) => {
        // Prefer an existing client already on this room, otherwise any PrivaChat window on our origin
        let matchingClient = null;
        for (let i = 0; i < windowClients.length; i++) {
          const client = windowClients[i];
          if (client.url && client.url.startsWith(self.location.origin)) {
            matchingClient = client;
            if (roomId && client.url.includes('/chat/' + roomId)) {
              break;
            }
          }
        }

        if (matchingClient) {
          const focusPromise = typeof matchingClient.focus === 'function'
            ? matchingClient.focus().catch(() => matchingClient)
            : Promise.resolve(matchingClient);

          return focusPromise.then((focusedClient) => {
            const clientToUse = focusedClient || matchingClient;
            try {
              clientToUse.postMessage({
                type: 'OPEN_ROOM_FROM_NOTIFICATION',
                roomId,
                url: targetPath,
              });
            } catch {
              // ignore postMessage failure
            }
            if (
              typeof clientToUse.navigate === 'function' &&
              (!clientToUse.url || !clientToUse.url.includes(targetPath))
            ) {
              return clientToUse.navigate(targetFullUrl).catch(() => {});
            }
          });
        }

        if (typeof self.clients.openWindow === 'function') {
          return self.clients.openWindow(targetFullUrl);
        }
      })
  );
});
