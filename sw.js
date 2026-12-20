const CACHE_PREFIX = 'chirpwire-';
const CACHE_NAME = `${CACHE_PREFIX}offline-v3`;
const ASSETS = [
  './',
  './index.html',
  './styles.css',
  './src/app.js',
  './src/chirpwire_engine.js',
  './manifest.webmanifest',
  './favicon.ico',
  './icon.svg',
  './icon-192.png'
];

self.addEventListener('install', event => {
  /* 'reload' skips the HTTP cache, so a new version never precaches the previous files. */
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(ASSETS.map(url => new Request(url, { cache: 'reload' })))));
  self.skipWaiting();
});

async function activate() {
  /* Other apps on this origin own their own caches; only this app's older versions are removed. */
  const keys = await caches.keys();
  const outdated = keys.filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME);
  await Promise.all(outdated.map(key => caches.delete(key)));
  await self.clients.claim();
  if (!outdated.length) return;
  /* An older worker already painted its cached page in open tabs, so reload them once. Not awaited:
     the navigation needs this worker to finish activating before it can be answered. */
  for (const client of await self.clients.matchAll({ type: 'window' })) client.navigate(client.url).catch(() => {});
}

self.addEventListener('activate', event => {
  event.waitUntil(activate());
});

async function respond(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) await cache.put(request, response.clone());
  return response;
}

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  event.respondWith(respond(event.request));
});
