// Family Safety service worker: makes the dashboard installable and opens it instantly.
// App files are fetched NETWORK-FIRST (so a new deploy shows up immediately - no stale versions)
// and fall back to the saved copy when offline. Data (Firestore) and images (Cloudinary) are not
// touched here - the Firebase SDK and the browser cache handle those.
const CACHE = "fs-shell-v6";
const SHELL = ["/", "/index.html", "/styles.css", "/manifest.webmanifest", "/icons/icon.svg",
  "/js/app.js", "/js/fb.js", "/js/util.js", "/js/icons.js", "/js/ui.js", "/js/actions.js", "/js/player.js"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== self.location.origin) return;
  e.respondWith(
    fetch(e.request)
      .then((r) => { if (r.ok) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); } return r; })
      .catch(() => caches.match(e.request).then((m) => m || caches.match("/index.html")))
  );
});
