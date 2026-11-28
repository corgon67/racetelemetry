// RaceLogger — © 2026 Josh "Yoshi" Retief. All rights reserved. See LICENSE.
// Offline app shell. The app is one HTML file + Leaflet; cache them so the
// home-screen icon opens (and times laps) with no signal at the venue.
//   index.html : network first, cache fallback  -> a deploy shows up on the
//                next load when online, and the last good copy works offline
//   vendor/*   : cache first                     -> never re-downloaded
//   firmware/* : network first, NO http cache   -> latest.json and the update files
//                are always the current release; the last copy only as an offline fallback
// Map tiles and /api/* are never cached here.
const VERSION = "rl-202611280307";
const SHELL = ["./", "./index.html", "./vendor/leaflet.js", "./vendor/leaflet.css", "./manifest.json", "./icon-192.png", "./icon-512.png",
  // the USB updater page (its firmware files are cached when first downloaded, see /firmware/ below)
  "./update.html",
  // the field guide (works offline in the paddock)
  "./guide.html", "./guide/map-tab.webp", "./guide/compare.webp", "./guide/group-courses.webp", "./guide/connection-log.webp", "./guide/first-launch.webp", "./guide/connection.webp", "./guide/drive-armed.webp", "./guide/drive-timing.webp", "./guide/drive-page.webp", "./guide/run-card.webp", "./guide/debrief.webp", "./guide/session-view.webp", "./guide/group-join.webp", "./guide/group-board.webp", "./guide/sessions.webp"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  if (url.pathname.startsWith("/api/")) return;
  if (url.pathname.includes("/firmware/")) {
    e.respondWith(fetch(e.request, { cache: "no-store" }).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(e.request, copy)); }
      return res;
    }).catch(() => caches.match(e.request).then((r) => r || Response.error())));
    return;
  }
  if (url.pathname.includes("/vendor/") || url.pathname.includes("/guide/") || /\/(icon-\d+\.png|manifest\.json)$/.test(url.pathname)) {
    e.respondWith(caches.match(e.request).then((r) => r || fetch(e.request).then((res) => {
      const copy = res.clone(); caches.open(VERSION).then((c) => c.put(e.request, copy)); return res;
    })));
    return;
  }
  // the app shell itself (navigations / index.html)
  if (e.request.mode === "navigate" || url.pathname.endsWith("/index.html") || url.pathname.endsWith("/")) {
    e.respondWith(fetch(e.request).then((res) => {
      const copy = res.clone(); caches.open(VERSION).then((c) => c.put(e.request, copy)); return res;
    }).catch(() => caches.match(e.request).then((r) => r || caches.match("./index.html"))));
  }
});
