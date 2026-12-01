// Kairos service worker: offline app shell + push notifications whose
// buttons ("Start break", "Skip", "+5 min") work without opening the app.

const VERSION = 'kairos-v20';
const SHELL = [
  '/',
  '/index.html',
  '/styles.css',
  '/manifest.webmanifest',
  '/js/app.js',
  '/js/api.js',
  '/js/engine.js',
  '/kairos.wasm',
  '/js/ctx.js',
  '/js/ui.js',
  '/js/sound.js',
  '/js/views/timer.js',
  '/js/views/stats.js',
  '/js/views/preferences.js',
  '/icons/icon.svg',
  '/icons/icon-light.svg',
  '/icons/icon-dark.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/badge-96.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// Stale-while-revalidate: answer from the device instantly, fetch the latest
// version in the background for next time. The app opens in milliseconds,
// online or not.
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  event.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const navigate = event.request.mode === 'navigate';
    const cached = await cache.match(navigate ? '/index.html' : event.request, { ignoreSearch: navigate });
    const network = fetch(event.request).then((res) => {
      if (res.ok && res.type === 'basic') cache.put(navigate ? '/index.html' : event.request, res.clone());
      return res;
    });
    if (cached) {
      event.waitUntil(network.catch(() => {}));
      return cached;
    }
    try {
      return await network;
    } catch {
      return (await cache.match('/index.html')) || Response.error();
    }
  })());
});

// --- push --------------------------------------------------------------------

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: 'Kairos', body: event.data?.text() || '' };
  }
  const isAndroid = /Android/i.test(self.navigator.userAgent);
  const options = {
    body: data.body || '',
    tag: data.tag || 'kairos',
    renotify: true,
    icon: '/icons/icon-192.png',
    badge: '/icons/badge-96.png',
    requireInteraction: !!data.require_interaction && !isAndroid,
    silent: !!data.silent,
    vibrate: data.silent ? undefined : [200, 100, 200],
    actions: (data.actions || []).slice(0, 2),
    data: { kind: data.kind },
    timestamp: Date.now(),
  };
  event.waitUntil(self.registration.showNotification(data.title || 'Kairos', options));
});

const ACTIONS = {
  start: { action: 'start' },
  skip: { action: 'skip' },
  pause: { action: 'pause' },
  stop: { action: 'stop' },
  extend: { action: 'extend', ms: 5 * 60 * 1000 },
};

self.addEventListener('notificationclick', (event) => {
  const cmd = ACTIONS[event.action];
  event.notification.close();
  if (cmd) {
    event.waitUntil(runAction(cmd));
  } else {
    event.waitUntil(focusApp());
  }
});

async function focusApp() {
  const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const w of wins) {
    if ('focus' in w) return w.focus();
  }
  return self.clients.openWindow('/#/timer');
}

async function runAction(cmd) {
  const token = await getToken();
  if (!token) return focusApp();
  try {
    const res = await fetch('/api/timer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ ...cmd, at: Date.now() }),
    });
    if (!res.ok) throw new Error(String(res.status));
    const snapshot = await res.json();
    const wins = await self.clients.matchAll({ type: 'window' });
    wins.forEach((w) => w.postMessage({ type: 'snapshot', snapshot }));
  } catch {
    return focusApp();
  }
}

function getToken() {
  return new Promise((resolve) => {
    const req = indexedDB.open('kairos', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onerror = () => resolve(null);
    req.onsuccess = () => {
      try {
        const get = req.result.transaction('kv').objectStore('kv').get('token');
        get.onsuccess = () => resolve(get.result || null);
        get.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    };
  });
}
