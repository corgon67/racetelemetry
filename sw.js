// RaceLogger — © 2026 Josh "Yoshi" Retief. All rights reserved. See LICENSE.
// Offline app shell. The app is one HTML file + Leaflet; cache them so the
// home-screen icon opens (and times laps) with no signal at the venue.
//   index.html : network first (gives up after NAV_TIMEOUT_MS on a weak signal),
//                cache fallback -> a deploy shows up on the next load when online,
//                and the last good copy works offline
//   vendor/*, guide/*, icons : cache first     -> never re-downloaded
//   firmware/* : network first, NO http cache   -> latest.json and the update files
//                are always the current release; the last copy only as an offline fallback
// /api/* is never cached. Map tiles (Esri World Imagery, other origin): only the tiles the driver
// actually viewed, in their own cache TILE_CACHE (kept across app updates), served cache-first
// ONLY while fresh by the server's Cache-Control max-age (Esri: 1 day), at most TILE_MAX of them,
// oldest out first. No prefetch / area download: the layer's terms say it "is not intended to be
// used to export tiles for offline" (see docs/overhaul/offline-maps-terms.md).
// Updates: install precaches the shell bypassing the HTTP cache (so the new cache holds
// the NEW index, never a stale one), then skipWaiting + clients.claim. A page that was
// already open when that happens gets a "controllerchange" and shows a gentle
// "updated — reopen" note (src/js/37-offline.js); it asks GET_VERSION to compare builds.
// Only ok, same-origin responses are ever written to the cache (a 404/500 mid-deploy
// must not replace the last good copy).
const VERSION = "rl-202611292048";
const NAV_TIMEOUT_MS = 4000;
const TILE_CACHE = "rl-tiles", TILE_MAX = 1500, TILE_DEFAULT_AGE_S = 86400;
const TILE_RE = /^https:\/\/server\.arcgisonline\.com\/ArcGIS\/rest\/services\/World_Imagery\/MapServer\/tile\/\d+\/\d+\/\d+$/;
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
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSION && k !== TILE_CACHE).map((k) => caches.delete(k))))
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
// ---- viewed map tiles ----
// freshness from the response's own headers: Cache-Control no-store/no-cache → never kept,
// max-age → that long, else Expires, else a day
function tileLife(res) {
  const cc = (res.headers.get("cache-control") || "").toLowerCase();
  if (/no-store|no-cache|private/.test(cc)) return 0;
  const m = /(?:^|,)\s*max-age=(\d+)/.exec(cc);
  if (m) return +m[1] * 1000;
  const ex = Date.parse(res.headers.get("expires") || "");
  if (isFinite(ex)) return Math.max(0, ex - Date.now());
  return TILE_DEFAULT_AGE_S * 1000;
}
const tileFresh = (r) => !!r && +(r.headers.get("x-rl-exp") || 0) > Date.now();
let tileTrimAt = 0;
function tileTrim(c) {
  if (Date.now() - tileTrimAt < 20000) return Promise.resolve();
  tileTrimAt = Date.now();
  return c.keys().then((ks) => {
    const over = ks.length - TILE_MAX;
    return over > 0 ? Promise.all(ks.slice(0, over).map((k) => c.delete(k))) : null;   // insertion order: oldest first
  }).catch(() => {});
}
function tileStore(req, res) {
  const life = tileLife(res);
  if (!res.ok || res.type !== "cors" || life <= 0) return Promise.resolve();
  return res.clone().blob().then((b) => {
    const h = new Headers();
    for (const k of ["content-type", "cache-control", "etag", "last-modified"]) { const v = res.headers.get(k); if (v) h.set(k, v); }
    h.set("x-rl-exp", String(Date.now() + life));
    return caches.open(TILE_CACHE).then((c) => c.delete(req.url).then(() => c.put(req.url, new Response(b, { status: 200, headers: h }))).then(() => tileTrim(c)));
  }).catch(() => {});
}
function tileFetch(e) {
  const url = e.request.url;
  e.respondWith(caches.open(TILE_CACHE).then((c) => c.match(url)).catch(() => null).then((hit) => {
    if (tileFresh(hit)) return hit;
    return fetch(e.request).then((res) => { e.waitUntil(tileStore(e.request, res)); return res; });
  }));
}
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method === "GET" && TILE_RE.test(e.request.url)) return tileFetch(e);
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
