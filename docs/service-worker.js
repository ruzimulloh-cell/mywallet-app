const CACHE_NAME = "mywallet-v3";

const APP_ROOT = self.registration.scope;

const APP_SHELL = [
  APP_ROOT,
  APP_ROOT + "manifest.json",
  APP_ROOT + "icon.png"
];

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => cache.addAll(APP_SHELL))
  );

  self.skipWaiting();
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(
        keys
          .filter(key => key.startsWith("mywallet-") && key !== CACHE_NAME)
          .map(key => caches.delete(key))
      )
    )
  );

  self.clients.claim();
});

self.addEventListener("fetch", event => {
  const request = event.request;

  if (request.method !== "GET") return;

  const url = new URL(request.url);

  if (url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith(new URL(APP_ROOT).pathname)) return;

  // Always prefer the newest online app files; use cache only when offline.
  event.respondWith(
    fetch(request)
      .then(response => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(request, copy));
        }
        return response;
      })
      .catch(async () => {
        return (
          await caches.match(request)
        ) || (
          request.mode === "navigate" ? await caches.match(APP_ROOT) : undefined
        ) || Response.error();
      })
  );
});
