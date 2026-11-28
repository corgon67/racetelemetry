// RaceLogger — © 2026 Josh "Yoshi" Retief. All rights reserved. See LICENSE.
// Venue leaderboards. ONE blob per (venue key, driver): bounded reads, no
// "first 200 in random order" truncation, and a name can only be updated by
// the phone that first claimed it on that board (per-install token).
//   POST /api/lb            {key, driver, time, sid?, token, lapM?} -> {ok, improved}
//                           409 = that name belongs to another phone here
//   GET  /api/lb/:key       -> {top:[best per driver], count}
// key = "lid-<layoutUid>" (the layout's stable id — same scheme as the group
// boards, so two layouts sharing a start line are two boards), or the legacy
// key from phones before layout ids: startline coords (3dp) + mode + lap-length
// bucket. Phones read both (the old entries still show). Club-trust: times
// aren't verified beyond plausibility, but entries can carry a shared session
// (sid) so anyone can open the actual lap.
export const KEY_RE = /^[a-z0-9.x-]{5,60}$/;
const NAME_RE = /^[\p{L}\p{N} .'_-]{1,24}$/u;

// Tokens are stored as a salted SHA-256 ("h1:<hex>"), never raw; an entry
// written before that (raw token) still verifies once and is rewritten hashed.
// Salt: env RL_TOKEN_SALT (per deployment) — changing it later orphans every
// stored token, so set it once. Same scheme in group.mjs / session.mjs.
const SALT = (typeof process !== "undefined" && process.env && process.env.RL_TOKEN_SALT) || "racelogger-token-v1";
export async function hashTok(t) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(SALT + ":" + String(t)));
  return "h1:" + [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const tokOk = (stored, raw, h) => !!stored && (stored === h || (!/^h1:/.test(stored) && stored === raw));

// plausibility: a lap faster than 70 m/s average is not a car lap on a club
// venue. Legacy keys end in the lap-length bucket (metres/100); a lid- key
// carries the phone's measured lap length (lapM) instead.
export function lapMetres(b) {
  const m = b.key.match(/x(\d+)$/);
  if (m) return +m[1] * 100;
  if (/^lid-/.test(b.key) && typeof b.lapM === "number" && Number.isFinite(b.lapM) && b.lapM > 0) return Math.min(b.lapM, 100000);
  return 0;
}

export async function handle(req, context, getStore) {
  const store = getStore("leaderboard");
  const url = new URL(req.url);
  const parts = url.pathname.split("/").filter(Boolean); // ["api","lb",key?]

  if (req.method === "POST") {
    const b = await req.json().catch(() => null);
    if (!b || typeof b.key !== "string" || !KEY_RE.test(b.key)
        || typeof b.time !== "number" || !Number.isFinite(b.time) || b.time < 5 || b.time > 3600
        || typeof b.driver !== "string" || !NAME_RE.test(b.driver.trim())
        || typeof b.token !== "string" || !/^[0-9a-f]{16,64}$/.test(b.token))
      return new Response("bad entry", { status: 400 });
    const lapM = lapMetres(b);
    if (lapM && b.time < lapM / 70) return new Response("implausible time", { status: 400 });
    const driver = b.driver.trim();
    const slot = b.key + "/" + driver.toLowerCase().replace(/[^a-z0-9]+/g, "_");
    const cur = await store.get(slot, { type: "json" }).catch(() => null);
    const th = await hashTok(b.token);
    if (cur && cur.token && !tokOk(cur.token, b.token, th))
      return new Response("name taken on this board", { status: 409 });
    const time = +b.time.toFixed(2);
    if (cur && typeof cur.time === "number" && cur.time <= time) {
      if (cur.token !== th) await store.setJSON(slot, { ...cur, token: th });   // legacy raw token -> hash
      return Response.json({ ok: true, improved: false, best: cur.time });
    }
    await store.setJSON(slot, {
      driver, time, date: Date.now(), token: th,
      sid: (typeof b.sid === "string" && /^[a-z0-9]{1,32}$/.test(b.sid)) ? b.sid : null,
    });
    return Response.json({ ok: true, improved: true });
  }

  if (req.method === "GET") {
    const key = decodeURIComponent(parts[2] || "");
    if (!KEY_RE.test(key)) return new Response("bad key", { status: 400 });
    const { blobs } = await store.list({ prefix: key + "/" });
    const got = await Promise.all(blobs.slice(0, 500).map(bl =>
      store.get(bl.key, { type: "json" }).catch(() => null)));
    const entries = got.filter(e => e && typeof e.time === "number")
      .map(({ token, ...e }) => e);   // the token never leaves the server
    entries.sort((a, b) => a.time - b.time);
    return Response.json({ top: entries.slice(0, 20), count: entries.length },
      { headers: { "cache-control": "public, max-age=30" } });
  }

  return new Response("method not allowed", { status: 405 });
}

export default async (req, context) => {
  const { getStore } = await import("@netlify/blobs");
  return handle(req, context, getStore);
};

export const config = { path: ["/api/lb", "/api/lb/*"] };
