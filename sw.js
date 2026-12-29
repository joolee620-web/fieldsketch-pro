/* FieldSketch Pro PWA v1.5.1 — Offline-first Service Worker */
const CACHE_NAME = "fieldsketch-pro-v1.5.1";
const ASSETS = [
  "./",
  "./index.html",
  "./fs_cloud_sync.js?v=1.5.0",
  "./fs_v130_addons.js?v=1.5.0",
  "./fs_v140_cad.js?v=1.5.0",
  "./fs_v150_ble_wall.js?v=1.5.0",
  "./manifest.webmanifest",
  "./icons/icon.svg"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  // Skip Supabase API / Storage calls so live sync never hits SW cache
  if (url.hostname.endsWith(".supabase.co")) return;
  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((res) => {
        if (res && res.ok && url.origin === self.location.origin) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      }).catch(() => cached || caches.match("./index.html"));
    })
  );
});
