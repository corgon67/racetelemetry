// RaceLogger — © 2026 Josh "Yoshi" Retief. All rights reserved. See LICENSE.
// Offline app shell. The app is one HTML file + Leaflet; cache them so the
// home-screen icon opens (and times laps) with no signal at the venue.
//   index.html : network first (gives up after NAV_TIMEOUT_MS on a weak signal),
//                cache fallback -> a deploy shows up on the next load when online,
//                and the last good copy works offline
//   vendor/*, guide/*, icons : cache first     -> never re-downloaded
//   firmware/* : network first, NO http cache   -> latest.json and the update files
//                are always the current release; the last copy only as an offline fallback
// Map tiles (other origin) and /api/* are never cached here.
// Updates: install precaches the shell bypassing the HTTP cache (so the new cache holds
// the NEW index, never a stale one), then skipWaiting + clients.claim. A page that was
// already open when that happens gets a "controllerchange" and shows a gentle
// "updated — reopen" note (src/js/37-offline.js); it asks GET_VERSION to compare builds.
// Only ok, same-origin responses are ever written to the cache (a 404/500 mid-deploy
// must not replace the last good copy).
const VERSION = "rl-202611281458";
const NAV_TIMEOUT_MS = 4000;
const SHELL = ["./", "./index.html", "./vendor/leaflet.js", "./vendor/leaflet.css", "./manifest.json", "./icon-192.png", "./icon-512.png",
  // the USB updater page (its firmware files are cached when first downloaded, see /firmware/ below)
  "./update.html",
  // the field guide (works offline in the paddock)
  "./guide.html", "./guide/map-tab.webp", "./guide/compare.webp", "./guide/group-courses.webp", "./guide/connection-log.webp", "./guide/first-launch.webp", "./guide/connection.webp", "./guide/drive-armed.webp", "./guide/drive-timing.webp", "./guide/drive-page.webp", "./guide/run-card.webp", "./guide/debrief.webp", "./guide/session-view.webp", "./guide/group-join.webp", "./guide/group-board.webp", "./guide/sessions.webp"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(VERSION)
    .then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: "reload" }))))
    .then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("message", (e) => {
  if (e.data === "GET_VERSION" && e.ports && e.ports[0]) e.ports[0].postMessage(VERSION);
});
// a response worth keeping: ok and our own origin (never opaque / error pages)
const keep = (res) => !!res && res.ok && res.type === "basic";
// a redirected response can't answer a navigation in some browsers: store a clean copy
const plain = (res) => (res.redirected ? res.blob().then((b) => new Response(b, { status: res.status, statusText: res.statusText, headers: res.headers })) : Promise.resolve(res));
function put(req, res) {
  if (!keep(res)) return Promise.resolve();
  return plain(res.clone()).then((r) => caches.open(VERSION).then((c) => c.put(req, r))).catch(() => {});
}
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  if (url.pathname.startsWith("/api/")) return;
  if (url.pathname.includes("/firmware/")) {
    const net = fetch(e.request, { cache: "no-store" });
    e.waitUntil(net.then((res) => put(e.request, res)).catch(() => {}));
    e.respondWith(net.catch(() => caches.match(e.request).then((r) => r || Response.error())));
    return;
  }
  if (url.pathname.includes("/vendor/") || url.pathname.includes("/guide/") || /\/(icon-\d+\.png|manifest\.json)$/.test(url.pathname)) {
    e.respondWith(caches.match(e.request, { ignoreSearch: true }).then((r) => r || fetch(e.request).then((res) => put(e.request, res).then(() => res))));
    return;
  }
  // the app shell itself (navigations / index.html), and the guide / updater pages
  if (e.request.mode === "navigate" || /\/(index|guide|update)\.html$/.test(url.pathname) || url.pathname.endsWith("/")) {
    const cached = () => caches.match(e.request, { ignoreSearch: true })
      .then((r) => r || (/\.html$|\/$/.test(url.pathname) ? null : caches.match(url.pathname + ".html")))   // pretty URL (/guide)
      .then((r) => r || caches.match("./index.html"));
    const net = fetch(e.request);
    e.waitUntil(net.then((res) => put(e.request, res)).catch(() => {}));
    // a weak signal at the venue: don't stare at a blank screen — the cached copy after a few
    // seconds (the network answer still refreshes the cache when it lands)
    e.respondWith(new Promise((resolve) => {
      let done = false;
      const fall = () => cached().then((r) => { if (r && !done) { done = true; resolve(r); } else if (!r) return net.then((res) => { if (!done) { done = true; resolve(res); } }); })
        .catch(() => { if (!done) { done = true; resolve(Response.error()); } });
      const t = setTimeout(fall, NAV_TIMEOUT_MS);
      net.then((res) => { clearTimeout(t); if (!done) { done = true; resolve(res); } })
        .catch(() => { clearTimeout(t); if (!done) cached().then((r) => { if (!done) { done = true; resolve(r || Response.error()); } }); });
    }));
  }
});
