// Tasks app service worker. Scoped to tasks/ so it never touches the travel app.
//
// It only keeps the app's own files. The tasks themselves never pass through here: the
// app keeps its last copy in localStorage and talks to Apps Script on another origin,
// which this worker deliberately leaves alone - a cached answer from the sheet would be
// a second, stale source of truth.
const CACHE = 'barbur-tasks-v2';

const SHELL = [
  './',
  './index.html',
  './manifest.json',
  './apps-script.txt',
  './icon-192.png',
  './icon-512.png',
  '../vendor/fonts/rubik-hebrew-400-normal.woff2',
  '../vendor/fonts/rubik-hebrew-600-normal.woff2',
  '../vendor/fonts/rubik-hebrew-700-normal.woff2',
  '../vendor/fonts/rubik-latin-400-normal.woff2',
  '../vendor/fonts/rubik-latin-600-normal.woff2',
  '../vendor/fonts/rubik-latin-700-normal.woff2'
];
const SHELL_FALLBACK = new URL('./index.html', self.location).href;

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE)
      // One at a time, so a single failed file does not leave no offline copy at all.
      .then(c => Promise.allSettled(SHELL.map(u => c.add(u))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      // Only our own old versions: the travel app's caches share this origin.
      .then(keys => Promise.all(keys.filter(k => k.startsWith('barbur-tasks-') && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

async function fromNetwork(req) {
  const res = await fetch(req);
  if (res && res.ok) (await caches.open(CACHE)).put(req, res.clone());
  return res;
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // The page: fresh when there is signal, so a deploy shows up on the next open;
  // the cached copy when there is none.
  if (req.mode === 'navigate') {
    e.respondWith(fromNetwork(req).catch(async () =>
      (await caches.match(req)) || caches.match(SHELL_FALLBACK)));
    return;
  }
  e.respondWith(caches.match(req).then(hit => hit || fromNetwork(req)));
});
