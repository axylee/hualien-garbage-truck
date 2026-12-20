/*
 * Service worker
 * - App 外殼(HTML / CSS / JS / 圖示 / Leaflet):可離線
 * - 路線班表:由 app.js 存在 localStorage(API 是 POST,Cache API 存不了)
 * - 即時位置(樂圾通 API)與地圖圖磚:一律走網路,這裡完全不攔截
 */
const VERSION = 'v33';
const CACHE = 'garbage-truck-shell-' + VERSION;
const SHELL = [
  './',
  'index.html',
  'css/style.css',
  'js/config.js',
  'js/official.js',
  'js/tracks.js',
  'audio/voice.wav',
  'js/app.js',
  'manifest.webmanifest',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js',
];
const CDN_HOSTS = new Set(['unpkg.com']);

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return; // API 是 POST → 直接走網路
  const url = new URL(req.url);

  // 固定版本的 CDN 檔案:快取優先
  if (CDN_HOSTS.has(url.hostname)) {
    event.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
      return res;
    })));
    return;
  }

  if (url.origin !== self.location.origin) return; // 圖磚等其他來源 → 直接走網路

  // 自己的檔案:網路優先(有新版立刻生效),離線時用快取
  // cache: 'no-cache' = 每次都向伺服器確認,不被瀏覽器的 10 分鐘 HTTP 快取卡住舊版
  event.respondWith(
    fetch(req.url, { cache: 'no-cache' }).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
      return res;
    }).catch(() => caches.match(req, { ignoreSearch: true })
      .then((hit) => hit || (req.mode === 'navigate' ? caches.match('index.html') : Response.error()))),
  );
});
