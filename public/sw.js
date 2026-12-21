/* سفرة - Service Worker: يخلي الموقع يشتغل كتطبيق ويفتح بسرعة حتى مع ضعف الشبكة */
const CACHE = 'sufra-real-v1';
const SHELL = ['/', '/style.css', '/app.js', '/icon-192.png'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/')) return; // بيانات الـ API دائماً من الشبكة
  // الشبكة أولاً (حتى تصلك التحديثات فوراً)، وعند انقطاعها نعرض آخر نسخة محفوظة
  e.respondWith(fetch(r).then((res) => { if (res.ok) { const cp = res.clone(); caches.open(CACHE).then((c) => c.put(r, cp)); } return res; })
    .catch(() => caches.match(r).then((m) => m || caches.match('/'))));
});

/* إشعارات تحديث الطلب */
self.addEventListener('push', (e) => {
  let d = {}; try { d = e.data.json(); } catch { /* */ }
  e.waitUntil(self.registration.showNotification(d.title || 'سفرة', { body: d.body || '', icon: '/icon-192.png', badge: '/icon-192.png', data: { url: d.url || '/' }, dir: 'rtl', lang: 'ar', vibrate: [200, 100, 200] }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close(); const url = e.notification.data.url;
  e.waitUntil(clients.matchAll({ type: 'window' }).then((cs) => { for (const c of cs) { if ('focus' in c) { c.navigate(url); return c.focus(); } } return clients.openWindow(url); }));
});
