// Service Worker untuk PWA FinStage (v10 - Rev P1/P2 Super Admin & Akun Accordion)
const CACHE_NAME = 'finstage-v10';
const NETWORK_TIMEOUT_MS = 3500;

const APP_SHELL = [
  './',
  './index.html',
  './manifest.json',
  './css/app.css',
  './js/config.js',
  './js/state.js',
  './js/api.js',
  './js/offline-db.js',
  './js/router.js',
  './js/ocr.js',
  './js/export.js',
  './js/app.js',
  './assets/banner-depan.webp',
  './assets/logo-finstage.webp',
  './assets/avatar-cewek.webp',
  './assets/avatar-cowok.webp',
  './assets/avatar-adminsuper.webp',
  './assets/nav-beranda.webp',
  './assets/nav-tambah.webp',
  './assets/nav-riwayat.webp',
  './assets/nav-reimburs.webp',
  './assets/nav-akun.webp',
  './icons/finstage-192.png',
  './icons/finstage-512.png',
  './icons/finstage-maskable-192.png',
  './icons/finstage-maskable-512.png',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-192.png',
  './icons/icon-maskable-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL.map((u) => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

function fetchWithTimeout(request, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(request, { signal: controller.signal }).finally(() => clearTimeout(timer));
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);

  if (
    req.method !== 'GET' ||
    url.hostname.includes('script.google.com') ||
    url.hostname.includes('script.googleusercontent.com') ||
    url.hostname.includes('workers.dev') ||
    url.pathname.startsWith('/api') ||
    url.pathname.startsWith('/files') ||
    url.origin !== self.location.origin
  ) {
    return;
  }

  event.respondWith(
    fetchWithTimeout(req, NETWORK_TIMEOUT_MS)
      .then((res) => {
        if (res && res.status === 200) {
          const copy = res.clone();
          event.waitUntil(
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy))
          );
        }
        return res;
      })
      .catch(async () => {
        const cached = await caches.match(req, { ignoreSearch: true });
        if (cached) return cached;
        if (req.mode === 'navigate') {
          const shell = await caches.match('./index.html');
          if (shell) return shell;
        }
        return Response.error();
      })
  );
});
