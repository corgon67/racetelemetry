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
// constant-time compare
function same(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  let d = a.length ^ b.length;
  for (let i = 0, n = Math.max(a.length, b.length); i < n; i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}
const tokOk = (stored, raw, h) => typeof stored === "string" && !!stored && (same(stored, h) || (!/^h1:/.test(stored) && same(stored, raw)));

// Abuse limits: posts per client per hour (IPv6 per /64 — see session.mjs ipBucket), and
// names per board (a flood of made-up names would otherwise push real drivers out of the
// 500 entries a GET reads).
export const LB_LIMITS = { postsPerHour: 120, namesPerBoard: 300, body: 8 * 1024 };
const RATE_WIN = 60 * 60 * 1000;
export function ipBucket(ip) {
  ip = String(ip || "unknown").trim().toLowerCase();
  const m4 = ip.match(/^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (m4) return m4[1];
  if (ip.includes(":")) {
    const [h, t] = ip.split("::");
    const hs = h ? h.split(":") : [], ts = t ? t.split(":") : [];
    const full = t != null ? hs.concat(Array(Math.max(0, 8 - hs.length - ts.length)).fill("0"), ts) : hs;
    return full.slice(0, 4).map((x) => (x.replace(/[^0-9a-f]/g, "") || "0").replace(/^0+(?=.)/, "")).join(":") + "::/64";
  }
  return ip.replace(/[^0-9a-z.]/g, "").slice(0, 64) || "unknown";
}
async function rateOk(req, context, getStore) {
  try {
    const rl = getStore("ratelimit"), now = Date.now();
    const k = "lb/" + ipBucket((context && context.ip) || req.headers.get("x-nf-client-connection-ip"));
    let rec = await rl.get(k, { type: "json" }).catch(() => null);
    if (!rec || typeof rec.t0 !== "number" || now - rec.t0 > RATE_WIN) rec = { t0: now, n: 0 };
    rec.n++;
    await rl.setJSON(k, rec);
    return rec.n <= LB_LIMITS.postsPerHour;
  } catch { return true; }   // a broken limiter must never block a real post
}
async function readJson(req, cap) {
  if (!/^application\/json\b/i.test(req.headers.get("content-type") || "")) return { bad: 415 };
  if (+(req.headers.get("content-length") || 0) > cap) return { bad: 413 };
  if (!req.body) return { j: null };
  const rd = req.body.getReader(), parts = []; let n = 0;
  for (;;) {
    const { done, value } = await rd.read(); if (done) break;
    n += value.length; if (n > cap) { try { await rd.cancel(); } catch {} return { bad: 413 }; }
    parts.push(value);
  }
  const all = new Uint8Array(n); let o = 0; for (const p of parts) { all.set(p, o); o += p.length; }
  try { return { j: JSON.parse(new TextDecoder().decode(all)) }; } catch { return { j: null }; }
}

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
    if (parts.length > 2) return new Response("not found", { status: 404 });
    const { j: b, bad } = await readJson(req, LB_LIMITS.body);
    if (bad === 415) return new Response("send JSON", { status: 415 });
    if (bad === 413) return new Response("too large", { status: 413 });
    if (!(await rateOk(req, context, getStore))) return new Response("too many posts — try later", { status: 429 });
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
    if (!cur) {   // a new name on this board: bounded
      const { blobs } = await store.list({ prefix: b.key + "/" });
      if (blobs.length >= LB_LIMITS.namesPerBoard) return new Response("board is full", { status: 409 });
    }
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
    let key = "";
    try { key = decodeURIComponent(parts[2] || ""); } catch { key = ""; }   // "%E0" etc: a 400, not a crash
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

// strong consistency (rate limits and name claims must see the latest write); a crash is a
// plain 500, never a stack trace
export default async (req, context) => {
  try {
    const { getStore } = await import("@netlify/blobs");
    return await handle(req, context, (name) => getStore({ name, consistency: "strong" }));
  } catch (e) {
    console.error("lb:", e);
    return new Response("server error", { status: 500 });
  }
};

export const config = { path: ["/api/lb", "/api/lb/*"] };
