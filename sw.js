// Service worker: menyimpan tampilan aplikasi agar bisa dibuka tanpa internet.
// Naikkan VERSI setiap kali file aplikasi diubah, supaya HP mengambil versi baru.
const VERSI = 'warung-sedulur-v23';
const FILE = ['./', './index.html', './app.js', './qr.js', './manifest.json', './icon-192.png', './icon-512.png', './logo.svg', './logo-ikon.svg', './logo-putih.svg', './icon-maskable-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSI).then(c => c.addAll(FILE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== VERSI).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  // Panggilan ke Apps Script (beda domain) dan POST tidak di-cache
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  // Network-first: ambil versi terbaru bila online, pakai cache bila offline
  e.respondWith(
    fetch(e.request)
      .then(res => {
        const salinan = res.clone();
        caches.open(VERSI).then(c => c.put(e.request, salinan));
        return res;
      })
      .catch(() => caches.match(e.request).then(r => r || caches.match('./index.html')))
  );
});
