// RaceLogger — © 2026 Josh "Yoshi" Retief. All rights reserved. See LICENSE.
// Venue leaderboards. ONE blob per (venue key, driver): bounded reads, no
// "first 200 in random order" truncation, and a name can only be updated by
// the phone that first claimed it on that board (per-install token).
//   POST /api/lb            {key, driver, time, sid?, token, lapM?, ls?} -> {ok, improved, v}
//                           409 = that name belongs to another phone here
//   GET  /api/lb/:key?ls=&v= -> {top:[best per driver], count, v, mine, versions:[{v,n,first,last,ls}], total}
// ls = the lines the time was set on (see LINE VERSIONS below): one best per driver PER line
// version (slot "<key>/<driver>.<v>"; entries from before have no version: "<key>/<driver>",
// listed as version "0"). A GET shows one version; the others are listed with their counts.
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

// ---- LINE VERSIONS (shared with boards.mjs and group.mjs) ----
// Every time posted to a shared board carries the lines it was set on: ls = {m: "loop"|"stage",
// s: [lat, lon, heading, dir|null] (start/finish, or the start of a stage), f: [...] (a stage's
// finish), n: split count}. heading = the line's own bearing (0–360, as the app stores it); dir =
// the direction it counts in (null = either way). Two drivers placing the same circuit's line a
// metre or two apart must land on ONE board, so versions are grouped with a tolerance, not a hash:
// same mode, start (and finish) within 10 m, line within 20°, and — when both say — the same
// direction (within 90°). Splits don't make a version (they move split times, not lap times); the
// count is kept for the record. Entries from before this carry no ls: they stay, as their own
// version "0" ("lines not recorded"), never merged into one that has lines.
export const LS_TOL = { m: 10, deg: 20, dir: 90 };
export const LS_MAX_VERSIONS = 12;   // per board: a new line version past this is refused (409)
export const VID_RE = /^[a-z0-9]{1,8}$/;
const fin = (x) => typeof x === "number" && Number.isFinite(x);
function lineOf(a) {
  if (!Array.isArray(a) || a.length < 3 || a.length > 4) return null;
  const [la, lo, h, d] = a;
  if (!fin(la) || !fin(lo) || !fin(h) || Math.abs(la) > 90 || Math.abs(lo) > 180 || h < -360 || h > 720) return null;
  if (d != null && (!fin(d) || d < -360 || d > 720)) return null;
  return [+la.toFixed(6), +lo.toFixed(6), Math.round(((h % 360) + 360) % 360), d == null ? null : Math.round(((d % 360) + 360) % 360)];
}
// the normalised signature, or null when it isn't one
export function validSig(x) {
  if (!x || typeof x !== "object" || Array.isArray(x)) return null;
  const m = x.m === "stage" ? "stage" : x.m === "loop" ? "loop" : null;
  if (!m) return null;
  const s = lineOf(x.s); if (!s) return null;
  let f = null;
  if (x.f != null) { f = lineOf(x.f); if (!f) return null; }
  const n = x.n == null ? 0 : x.n;
  if (!Number.isInteger(n) || n < 0 || n > 40) return null;
  return f && m === "stage" ? { m, s, f, n } : { m, s, n };
}
// a sig from the query string (?ls=<json>), or null
export function sigParam(sp) {
  const raw = sp.get("ls");
  if (!raw || raw.length > 300) return null;
  try { return validSig(JSON.parse(raw)); } catch { return null; }
}
const metres = (a, b) => {
  const k = Math.PI / 180, x = (b[1] - a[1]) * k * Math.cos(((a[0] + b[0]) / 2) * k), y = (b[0] - a[0]) * k;
  return Math.hypot(x, y) * 6371008;
};
const angDiff = (a, b, period) => { const d = Math.abs(((a - b) % period + period) % period); return Math.min(d, period - d); };
function lineClose(a, b) {
  if (metres(a, b) > LS_TOL.m) return false;
  if (angDiff(a[2], b[2], 180) > LS_TOL.deg) return false;   // the line itself: 0° and 180° are one line
  if (a[3] != null && b[3] != null && angDiff(a[3], b[3], 360) > LS_TOL.dir) return false;   // counted the other way
  return true;
}
// how far apart two signatures are (Infinity = a different version)
export function sigDist(a, b) {
  if (!a || !b || a.m !== b.m) return Infinity;
  if (!lineClose(a.s, b.s)) return Infinity;
  if (!!a.f !== !!b.f) return Infinity;
  if (a.f && !lineClose(a.f, b.f)) return Infinity;
  return metres(a.s, b.s) + (a.f ? metres(a.f, b.f) : 0);
}
export const sigSame = (a, b) => sigDist(a, b) < Infinity;
// the version a signature belongs to among records {v, ls}: the nearest one in tolerance, or null
export function pickVersion(sig, recs) {
  if (!sig) return null;
  let best = null, bd = Infinity;
  for (const r of recs) {
    if (!r || !r.v || !r.ls) continue;
    const d = sigDist(sig, r.ls);
    if (d < bd) { bd = d; best = r.v; }
  }
  return best;
}
export const newVid = () => { const b = crypto.getRandomValues(new Uint8Array(6)); return [...b].map((x) => "abcdefghijkmnpqrstuvwxyz23456789"[x & 31]).join(""); };
// the versions on a board, most entries first: [{v, n, first, last, ls}] — v "0" = lines not recorded.
// ls = the lines of the version's first entry (what the phone compares with its own).
export function versionsOf(recs) {
  const by = new Map();
  for (const r of recs) {
    if (!r) continue;
    const v = r.v || "0", at = typeof r.date === "number" ? r.date : 0;
    let o = by.get(v);
    if (!o) { o = { v, n: 0, first: at, last: at, ls: v === "0" ? null : r.ls || null }; by.set(v, o); }
    o.n++;
    if (at < o.first) { o.first = at; if (v !== "0" && r.ls) o.ls = r.ls; }
    if (at > o.last) o.last = at;
  }
  return [...by.values()].sort((a, b) => b.n - a.n || b.last - a.last);
}
// DAY ONE (Josh 2026-12-03, "soft"): while a board has only ONE recorded line version, the times
// with no lines recorded ("0") are shown IN it, each flagged nr (the app tags them "lines not
// recorded") — they were almost certainly set on those same lines. From the board's first line move
// (a second recorded version) they are their own version "0" again, one tap away.
// softMain(versions) -> the version id they fold into, or null (strict: no fold)
export function softMain(vers) {
  const rec = vers.filter((x) => x.v !== "0" && x.n > 0);
  return rec.length === 1 && vers.some((x) => x.v === "0" && x.n > 0) ? rec[0].v : null;
}
// the shown versions list once "0" is folded into main: main counts them (nr = how many), no "0" row
export function softList(vers, main, n, nr) {
  return vers.filter((x) => x.v !== "0").map((x) => (x.v === main ? { ...x, n, nr } : x));
}
// one row per who(e): the faster of a recorded and an unrecorded time (the board is a best per driver)
export function bestPer(list, who) {
  const by = new Map();
  for (const e of list) { const k = who(e), h = by.get(k); if (!h || e.time < h.time) by.set(k, e); }
  return [...by.values()];
}
// which version a GET shows: ?v= when given and on the board; else the asking phone's own lines
// (?ls=) when anyone has a time on them; else the version with the most times.
// -> {v, mine}  (mine = the version id matching the phone's lines, or null)
export function chooseVersion(vers, recs, sig, want) {
  const mine = pickVersion(sig, recs);
  if (want && vers.some((x) => x.v === want)) return { v: want, mine };
  if (mine && vers.some((x) => x.v === mine)) return { v: mine, mine };
  return { v: vers.length ? vers[0].v : (mine || "0"), mine };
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
    const ls = b.ls == null ? null : validSig(b.ls);
    if (b.ls != null && !ls) return new Response("bad lines", { status: 400 });
    const driver = b.driver.trim();
    const dslug = driver.toLowerCase().replace(/[^a-z0-9]+/g, "_");
    const th = await hashTok(b.token);
    // the board's entries (bounded by namesPerBoard): which line version this time is on, and
    // the name claim — a name belongs to the phone that first used it here, on every version
    const { blobs } = await store.list({ prefix: b.key + "/" });
    let v = null, cur = null;
    if (ls) {
      const recs = (await Promise.all(blobs.slice(0, 500).map(async (bl) => {
        const e = await store.get(bl.key, { type: "json" }).catch(() => null);
        return e ? { ...e, _k: bl.key } : null;
      }))).filter(Boolean);
      const other = recs.find((e) => e._k.slice(b.key.length + 1).split(".")[0] === dslug && e.token && !tokOk(e.token, b.token, th));
      if (other) return new Response("name taken on this board", { status: 409 });
      v = pickVersion(ls, recs);
      if (!v) {
        if (new Set(recs.filter((e) => e.v).map((e) => e.v)).size >= LS_MAX_VERSIONS) return new Response("too many line versions on this board", { status: 409 });
        v = newVid();
      }
      cur = recs.find((e) => e._k === b.key + "/" + dslug + "." + v) || null;
      if (cur) delete cur._k;
    } else {
      cur = await store.get(b.key + "/" + dslug, { type: "json" }).catch(() => null);
      if (cur && cur.token && !tokOk(cur.token, b.token, th))
        return new Response("name taken on this board", { status: 409 });
    }
    const slot = b.key + "/" + dslug + (v ? "." + v : "");
    if (!cur && blobs.length >= LB_LIMITS.namesPerBoard)   // a new entry on this board: bounded
      return new Response("board is full", { status: 409 });
    const time = +b.time.toFixed(2);
    if (cur && typeof cur.time === "number" && cur.time <= time) {
      if (cur.token !== th) await store.setJSON(slot, { ...cur, token: th });   // legacy raw token -> hash
      return Response.json({ ok: true, improved: false, best: cur.time, v: v || "0" });
    }
    await store.setJSON(slot, {
      driver, time, date: Date.now(), token: th,
      sid: (typeof b.sid === "string" && /^[a-z0-9]{1,32}$/.test(b.sid)) ? b.sid : null,
      ...(v ? { ls, v } : {}),
    });
    return Response.json({ ok: true, improved: true, v: v || "0" });
  }

  if (req.method === "GET") {
    let key = "";
    try { key = decodeURIComponent(parts[2] || ""); } catch { key = ""; }   // "%E0" etc: a 400, not a crash
    if (!KEY_RE.test(key)) return new Response("bad key", { status: 400 });
    const { blobs } = await store.list({ prefix: key + "/" });
    const got = await Promise.all(blobs.slice(0, 500).map(bl =>
      store.get(bl.key, { type: "json" }).catch(() => null)));
    const all = got.filter(e => e && typeof e.time === "number")
      .map(({ token, ...e }) => e);   // the token never leaves the server
    // one line version at a time (?v=, else the phone's own lines ?ls=, else the busiest);
    // the others are listed with their counts so they stay one tap away
    const versions = versionsOf(all);
    const wantV = url.searchParams.get("v");
    const { v, mine } = chooseVersion(versions, all, sigParam(url.searchParams), wantV && VID_RE.test(wantV) ? wantV : null);
    const main = softMain(versions);
    if (main && (!wantV || wantV === "0" || wantV === main || v === "0")) {   // day one: the unrecorded times shown in it, tagged
      const entries = bestPer(all.filter((e) => e.v === main || !e.v), (e) => String(e.driver || "").toLowerCase())
        .map((e) => (e.v ? e : { ...e, nr: true }));
      entries.sort((a, b) => a.time - b.time);
      return Response.json({ top: entries.slice(0, 20), count: entries.length, v: main, mine,
        versions: softList(versions, main, entries.length, entries.filter((e) => e.nr).length), total: all.length },
        { headers: { "cache-control": "public, max-age=30" } });
    }
    const entries = all.filter((e) => (e.v || "0") === v);
    entries.sort((a, b) => a.time - b.time);
    return Response.json({ top: entries.slice(0, 20), count: entries.length, v, mine, versions, total: all.length },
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
