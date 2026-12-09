// Web Push の受け取り（docs/architecture.md の 5.3）。vite-plugin-pwa が作る Service Worker に importScripts で取り込む。
// 中身は Hub が送る JSON（{ title, body, url, tag, kind }）。押したら、開いている画面に開く先を知らせる（無ければ開く）。
self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: event.data ? event.data.text() : 'AgentPWA' };
  }
  const title = data.title || 'AgentPWA';
  event.waitUntil(
    (async () => {
      await self.registration.showNotification(title, {
        body: data.body || '',
        tag: data.tag || undefined,
        renotify: !!data.tag,
        icon: '/icon-192.png',
        badge: '/icon-192.png',
        data: { url: data.url || '/', kind: data.kind },
      });
      // 画面を開いていれば、済んだ通知を閉じてもらう（ブラウザを起動した直後に、ためられていた通知がまとめて届くことがあるため。
      // 閉じるかどうかは画面が今のセッションの状態で決める。packages/web/src/lib/notify.ts の closeStaleNotifications）
      const wins = await self.clients.matchAll({ type: 'window' });
      for (const w of wins) w.postMessage({ type: 'agentpwa:notified' });
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const win = wins.find((w) => new URL(w.url).origin === self.location.origin);
      if (win) {
        await win.focus();
        win.postMessage({ type: 'agentpwa:open', url });
        return;
      }
      await self.clients.openWindow(url);
    })(),
  );
});
