// RaceLogger — © 2026 Josh "Yoshi" Retief. All rights reserved. See LICENSE.
// Groups: everyone at the same event, on the same course, on one board.
// No accounts — a 6-character code (QR or typed) is the invite, and the
// per-install token a phone joined with is its permission to post.
//   POST /api/group                    {name, driver, token, car?}        -> {code, adminToken, group}
//   GET  /api/group/:code[?layout=k]                                      -> group view (below)
//   POST /api/group/:code/join         {driver, token, car?}              -> {ok, members, group}
//   PUT  /api/group/:code/course       {adminToken, course:<track bundle>} -> {ok, courseKey, courseRev, courses}
//   GET  /api/group/:code?layout=k&lv=v  one line version of that board (below)
//   POST /api/group/:code/lap          {driver, token, layoutKey, time, sectors?, sid?, sess?, runs?, car?, ls?}
//                                                                         -> {ok, improved, best}
//   POST /api/group/:code/leave        {token}                            -> {ok}
// group view = {code, name, created, updated, course, courseKey, courseRev,
//   courses:[{key, name, mode, layoutUid, setAt, rev, current}], layoutCourse,
//   members:[{driver, car, joined, admin}], layout, layouts:[{key,n}],
//   board:[{rank, driver, car, best, gapAhead, gapFirst, runs, updated, sid, sectors}], count,
//   lv, lineVersions:[{v, n, first, last, ls, course}]}
// LINE VERSIONS: each session's time carries the lines it was set on (ls, see leaderboard.mjs).
// An organiser who moves a course's lines updates the course IN PLACE (same key), so a board
// would otherwise mix times from before and after the move: the board shows one line version
// at a time — ?lv=, else the course's own lines when anyone has a time on them, else the busiest
// — and lists the others (n = drivers with a time on it). A post without ls on one of the group's
// courses (an older app) gets that course's current lines. Times stored before this carry no ls:
// set after the course's lines were last set (setAt) = on them; earlier = version "0" (lines not
// recorded), still listed. Grouped with the same tolerance as the boards.
// SEVERAL COURSES (an autocross event runs two layouts in a day): every SET COURSE of
// a new layout adds it to meta.courses; the newest set is "current" (course/courseKey
// in the view — what older phones read). Re-setting a course already on the list
// (a rename, moved lines) updates it in place and makes it current again. Each course
// has its own board (its key); ?layout=<key> picks one, and layoutCourse is then its
// bundle (so a phone can time on it). A group from before this holds meta.course only.
// Storage: Netlify Blobs, store "groups". One blob per thing that changes
// independently, so two phones posting at once never overwrite each other:
//   CODE            meta {name, created, adminToken, courseRev, courseKey,
//                         courses:[{course, key, legacyKey, setAt, rev}]}  (legacy: course, courseLegacyKey)
// Board keys: "lid-<layoutUid>" (the layout's stable id), or a legacy start-cell key
// ("-33.900x18.600xloop") from phones before layout ids; the course's old legacy key
// is read as part of the course board.
//   CODE/a          last activity {t} (groups expire 14 days after it)
//   CODE/m/<slot>   member {driver, car, token, joined}
//   CODE/l/<layout>/<slot>  board entry {driver, car, token, sessions:{sess:{best,runs,sectors,sid,at}}}
// Best-per-driver: each phone session reports its own best (re-posts from the
// same session correct it — a provisional live time replaced by the logger's
// recording); across sessions the fastest stands, so a slower day never
// overwrites a faster one. Tokens (install + admin) are stored only as a salted
// SHA-256 ("h1:<hex>", hashTok) and never returned; a blob written before that
// (raw token) still verifies once and is rewritten as the hash.

import { validSig, sigDist, VID_RE } from "./leaderboard.mjs";

export const CODE_ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";   // no 0/O/1/I
export const CODE_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/;
export const NAME_RE = /^[\p{L}\p{N} .'_#&()+-]{1,24}$/u;
export const TOKEN_RE = /^[0-9a-f]{16,64}$/;
export const ADMIN_RE = /^[a-z0-9]{16,40}$/;
export const LAYOUT_RE = /^[a-z0-9.x-]{3,60}$/;
export const SID_RE = /^[a-z0-9]{1,32}$/;
export const SESS_RE = /^[A-Za-z0-9_-]{1,40}$/;
export const UID_RE = /^[a-z0-9]{8,24}$/;   // a layout's stable id (the phone's track.layoutUid)
export const EXPIRE_MS = 14 * 24 * 3600 * 1000;
export const LIMITS = { members: 60, entriesPerLayout: 200, layouts: 20, sessionsPerEntry: 30,
  sectors: 20, body: 64 * 1024, courseBody: 1024 * 1024, outline: 5000, gates: 40, groupName: 40, courses: 8 };
// Rate limits (per hour). A group day is 5-60 phones behind ONE public address (venue Wi-Fi,
// a phone hotspot, mobile carrier NAT), so anything a member does is limited per member
// TOKEN, never per address — a shared address must not run out mid-day, and someone else on
// the same network can't use it up. Per-address limits are only for what is anonymous:
// creating groups, a phone that isn't a member yet (new join, a wrong admin token, a lap or
// leave with a token that isn't in the group) and guessing codes (MISS_MAX below).
//   create  new groups per address          anon   anonymous writes per address
//   token   writes per member token          course SET COURSE per group
export const RATES = { create: 12, anon: 120, token: 300, course: 60, miss: 40 };
const RATE_WIN = 60 * 60 * 1000;

const isNum = (v) => typeof v === "number" && Number.isFinite(v);
// salt: env RL_TOKEN_SALT (per deployment; set it once — changing it orphans every stored
// token), else a constant. Same scheme in leaderboard.mjs / session.mjs.
const SALT = (typeof process !== "undefined" && process.env && process.env.RL_TOKEN_SALT) || "racelogger-token-v1";
export async function hashTok(t) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(SALT + ":" + String(t)));
  return "h1:" + [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
// stored = what a blob holds (a hash, or a legacy raw token); raw = what the phone sent; h = hashTok(raw)
// constant-time compare (token hashes / legacy raw tokens)
export function same(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  let d = a.length ^ b.length;
  for (let i = 0, n = Math.max(a.length, b.length); i < n; i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}
export const tokOk = (stored, raw, h) => typeof stored === "string" && !!stored && (same(stored, h) || (!/^h1:/.test(stored) && same(stored, raw)));
// keys that must never become object properties from client input (sessions map)
const RESERVED = new Set(["__proto__", "constructor", "prototype", "hasOwnProperty", "toString", "valueOf"]);
// IPv6 per /64 (one connection owns a whole /64 — per-address limits would be free to dodge)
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
// strings and numbers only: String() of a deeply nested array recurses until the stack blows
export const clean = (v, max) => (typeof v === "string" || typeof v === "number" ? String(v) : "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, max);

// ---- pure helpers (exported for tests) ----
export function genCode(rand) {
  // rand(n) -> Uint8Array of n random bytes. 32 symbols = 5 bits per byte, no modulo bias.
  const b = (rand || ((n) => crypto.getRandomValues(new Uint8Array(n))))(6);
  return [...b].map((x) => CODE_ALPHA[x & 31]).join("");
}
export function normCode(c) {
  const s = String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return CODE_RE.test(s) ? s : null;
}
export const slotOf = (driver) => clean(driver, 24).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "_";
export function validName(n) { return typeof n === "string" && NAME_RE.test(n.trim()); }
export function validCar(c) { return c == null || c === "" || (typeof c === "string" && NAME_RE.test(c.trim())); }

// distance along a lat/lon polyline (metres)
function polyLen(pts) {
  let d = 0;
  for (let i = 1; i < pts.length; i++) {
    const [a, b] = pts[i - 1], [c, e] = pts[i];
    const x = (e - b) * Math.PI / 180 * Math.cos((a + c) / 2 * Math.PI / 180), y = (c - a) * Math.PI / 180;
    d += 6371000 * Math.hypot(x, y);
  }
  return d;
}
// The shared course = a track bundle (same shape as SHARE TRACK links), shape-checked.
export function shapeCourse(j) {
  if (!j || typeof j !== "object") return null;
  const num = (v, d) => (isNum(v) ? v : d);
  const gates = (Array.isArray(j.gates) ? j.gates : []).slice(0, LIMITS.gates).map((g) =>
    (g && typeof g === "object" && Math.abs(num(g.la, NaN)) <= 90 && Math.abs(num(g.lo, NaN)) <= 180)
      ? { id: clean(g.id, 24) || "g", role: ["startfinish", "start", "finish", "split"].includes(g.role) ? g.role : "split",
          la: g.la, lo: g.lo, name: clean(g.name, 16), code: clean(g.code, 4),
          heading: num(g.heading, 90), width: Math.max(4, Math.min(60, num(g.width, 16))),
          ...(isNum(g.dir) ? { dir: g.dir } : {}) }
      : null).filter(Boolean);
  const mode = j.mode === "stage" ? "stage" : "loop";
  if (!gates.some((g) => g.role === (mode === "stage" ? "start" : "startfinish"))) return null;
  const outline = Array.isArray(j.outline)
    ? j.outline.filter((p) => Array.isArray(p) && Math.abs(num(p[0], NaN)) <= 90 && Math.abs(num(p[1], NaN)) <= 180)
        .map((p) => [p[0], p[1]]).slice(0, LIMITS.outline)
    : undefined;
  return { app: "RaceLogger", version: 1, kind: "track", attempts: [], track: clean(j.track || "Group course", 40) || "Group course",
    mode, gates, ...(outline && outline.length ? { outline } : {}),
    ...(typeof j.layoutUid === "string" && UID_RE.test(j.layoutUid) ? { layoutUid: j.layoutUid } : {}) };
}
// layout key of a course: "lid-<layoutUid>" — the layout's own stable id, so two
// layouts that share a start line (club vs national circuit, two autocross courses
// off one grid) are two boards. A course from an older phone (no uid) keeps the
// legacy key: start line (3 dp ≈ 100 m) + mode.
export function legacyKeyOf(c) {
  if (!c) return null;
  const sg = c.gates.find((g) => g.role === "startfinish" || g.role === "start");
  return sg ? (sg.la.toFixed(3) + "x" + sg.lo.toFixed(3) + "x" + c.mode).toLowerCase() : null;
}
export function courseKeyOf(c) {
  if (!c) return null;
  if (c.layoutUid && UID_RE.test(c.layoutUid)) return "lid-" + c.layoutUid;
  return legacyKeyOf(c);
}
// the group's courses, oldest first — the last one is current. A group from before
// several courses holds only meta.course (+ courseKey / courseLegacyKey).
export function coursesOf(meta) {
  if (!meta) return [];
  if (Array.isArray(meta.courses) && meta.courses.length) return meta.courses;
  return meta.course ? [{ course: meta.course, key: meta.courseKey || courseKeyOf(meta.course),
    legacyKey: meta.courseLegacyKey || null, setAt: meta.created || 0, rev: meta.courseRev || 1 }] : [];
}
export const currentCourse = (meta) => { const cs = coursesOf(meta); return cs.length ? cs[cs.length - 1] : null; };
// the course a board key belongs to (its own key, or the start-cell key older phones posted it under)
export const courseForKey = (meta, k) => coursesOf(meta).find((c) => c.key === k || (c.legacyKey && c.legacyKey === k)) || null;
// SET COURSE: a course already on the list (same key; or an older phone's start-cell course
// now re-sent with its layout uid) is updated in place; a new one is added. Either way it
// becomes current (moves to the end). Bounded: the oldest non-current course drops off.
export function addCourse(meta, course, now) {
  const key = courseKeyOf(course), lk = legacyKeyOf(course);
  const legacyKey = lk && lk !== key ? lk : null;
  const same = (c) => c.key === key || (legacyKey && !(c.course && c.course.layoutUid) && c.key === legacyKey);
  const list = coursesOf(meta);
  const was = list.find(same);
  const rev = (meta.courseRev || 0) + 1;
  const entry = { course, key, legacyKey: legacyKey || (was && was.legacyKey !== key ? was.legacyKey : null) || null,
    setAt: now, firstAt: (was && (was.firstAt || was.setAt)) || now, rev };
  const next = list.filter((c) => !same(c)).concat([entry]);
  while (next.length > LIMITS.courses) next.shift();
  meta.courses = next;
  meta.courseKey = key; meta.courseRev = rev;
  delete meta.course; delete meta.courseLegacyKey;   // the list is the record now (no second copy of the bundle)
  return entry;
}
// plausibility floor: a lap faster than 70 m/s average over the course isn't a car lap
export function minTimeFor(course) {
  if (!course || !course.outline || course.outline.length < 2) return 5;
  const L = polyLen(course.outline);
  return Math.max(5, L / 70);
}
export function validateLap(b, course, courseKey, legacyKey) {
  if (!b || typeof b !== "object") return "bad entry";
  if (!validName(b.driver)) return "bad driver name";
  if (typeof b.token !== "string" || !TOKEN_RE.test(b.token)) return "bad token";
  if (typeof b.layoutKey !== "string" || !LAYOUT_RE.test(b.layoutKey)) return "bad layout";
  if (!isNum(b.time) || b.time < 5 || b.time > 3600) return "bad time";
  if (courseKey && (b.layoutKey === courseKey || (legacyKey && b.layoutKey === legacyKey)) && b.time < minTimeFor(course)) return "implausible time";
  if (b.sectors != null && (!Array.isArray(b.sectors) || b.sectors.length > LIMITS.sectors
      || b.sectors.some((x) => x != null && !(isNum(x) && x >= 0 && x <= 3600)))) return "bad sectors";
  if (b.sid != null && !(typeof b.sid === "string" && SID_RE.test(b.sid))) return "bad sid";
  if (b.sess != null && !(typeof b.sess === "string" && SESS_RE.test(b.sess) && !RESERVED.has(b.sess))) return "bad session";
  if (b.runs != null && !(Number.isInteger(b.runs) && b.runs >= 0 && b.runs < 10000)) return "bad runs";
  if (!validCar(b.car)) return "bad car";
  if (b.ls != null && !validSig(b.ls)) return "bad lines";
  return null;
}
// keep(session) limits the best to one line version (default: every session)
const entryBest = (e, keep) => {
  let best = null;
  for (const [k, s] of Object.entries((e && e.sessions && typeof e.sessions === "object" && e.sessions) || {}))
    if (s && isNum(s.best) && (!keep || keep(s)) && (!best || s.best < best.best)) best = { ...s, sess: k };
  return best;
};
// the lines of a course bundle, as the phone signs them (dashboard 63-linesig lsSigOf — keep in step)
export function sigOfCourse(c) {
  if (!c || !Array.isArray(c.gates)) return null;
  const mode = c.mode === "stage" ? "stage" : "loop";
  const sg = c.gates.find((g) => g.role === (mode === "stage" ? "start" : "startfinish")) || c.gates.find((g) => g.role === "startfinish" || g.role === "start");
  if (!sg) return null;
  const fg = mode === "stage" ? c.gates.find((g) => g.role === "finish") : null;
  const ln = (g) => [g.la, g.lo, isNum(g.heading) ? g.heading : 90, isNum(g.dir) ? g.dir : null];
  return validSig({ m: mode, s: ln(sg), ...(fg ? { f: ln(fg) } : {}), n: c.gates.filter((g) => g.role === "split").length });
}
// a stable short id for a version (from its first lines)
export function vidOf(ls) {
  const t = JSON.stringify([ls.m, ls.s.slice(0, 3), ls.f ? ls.f.slice(0, 3) : null]);
  let h = 2166136261;
  for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619); }
  return "g" + (h >>> 0).toString(36).slice(0, 7);
}
// group the sessions on a board into line versions: seed = the course's own lines (when known),
// then each session (oldest first) joins the nearest version in tolerance or starts one.
// -> {of(session) -> version id, list:[{v, n, first, last, ls, course}]}
// A session stored without lines (before line versions) set AFTER the course was last set (seedAt:
// the course's setAt — moving its lines re-sets it) was on those lines: it joins the seed version.
export function lineVersions(entries, seed, seedAt) {
  const vers = [];
  if (seed) vers.push({ v: vidOf(seed), ls: seed, course: true, drivers: new Set(), first: 0, last: 0 });
  const all = [];
  for (const e of entries) for (const s of Object.values((e && e.sessions) || {})) if (s && isNum(s.best)) all.push([e, s]);
  all.sort((a, b) => (a[1].at || 0) - (b[1].at || 0));
  const ofS = new Map();
  for (const [e, s] of all) {
    let ver = null;
    if (!s.ls && seed && seedAt && (s.at || 0) >= seedAt) ver = vers[0];
    else if (s.ls) {
      let bd = Infinity;
      for (const x of vers) { if (x.v === "0") continue; const d = sigDist(s.ls, x.ls); if (d < bd) { bd = d; ver = x; } }
      if (!ver) { ver = { v: vidOf(s.ls), ls: s.ls, course: false, drivers: new Set(), first: 0, last: 0 }; vers.push(ver); }
    } else {
      ver = vers.find((x) => x.v === "0");
      if (!ver) { ver = { v: "0", ls: null, course: false, drivers: new Set(), first: 0, last: 0 }; vers.push(ver); }
    }
    ofS.set(s, ver.v);
    ver.drivers.add((e.driver || "").toLowerCase());
    const at = s.at || 0;
    if (!ver.first || at < ver.first) ver.first = at;
    if (at > ver.last) ver.last = at;
  }
  const list = vers.map((x) => ({ v: x.v, n: x.drivers.size, first: x.first, last: x.last, ls: x.ls, course: x.course }))
    .sort((a, b) => b.n - a.n || b.last - a.last);
  return { of: (s) => ofS.get(s) || null, list };
}
// Fold one post into a driver's board entry. Same session: replace (it's a
// correction of that session's own best). Other sessions: untouched, so the
// fastest across sessions always stands. Returns {entry, improved, best}.
export function mergeLap(cur, b, now) {
  // improved = faster than this driver's best ON THE SAME LINES (a time on moved lines is its own)
  const ls = b.ls != null ? validSig(b.ls) : null;
  const sameLines = (s) => (ls ? !!s.ls && sigDist(ls, s.ls) < Infinity : !s.ls);
  const before = entryBest(cur, sameLines);
  const e = { driver: clean(b.driver, 24), car: b.car ? clean(b.car, 24) : (cur && cur.car) || "",
    token: b.token, sessions: { ...((cur && cur.sessions) || {}) } };
  const k = b.sess && !RESERVED.has(b.sess) ? b.sess : "_";
  const prev = Object.prototype.hasOwnProperty.call(e.sessions, k) ? e.sessions[k] : undefined;
  const time = +b.time.toFixed(3);
  const sid = b.sid || (prev && Math.abs(prev.best - time) < 0.0005 ? prev.sid : null) || null;
  e.sessions[k] = { best: time, runs: b.runs != null ? b.runs : Math.max(1, (prev && prev.runs) || 0),
    sectors: Array.isArray(b.sectors) ? b.sectors.map((x) => (x == null ? null : +x.toFixed(3))) : (prev && Math.abs(prev.best - time) < 0.0005 ? prev.sectors : []),
    sid, at: now, ...(ls ? { ls } : {}) };
  // bounded history: drop the oldest sessions, never the best one
  const keys = Object.keys(e.sessions);
  if (keys.length > LIMITS.sessionsPerEntry) {
    const bestK = entryBest(e).sess;
    keys.filter((x) => x !== bestK).sort((a, c) => e.sessions[a].at - e.sessions[c].at)
      .slice(0, keys.length - LIMITS.sessionsPerEntry).forEach((x) => delete e.sessions[x]);
  }
  const after = entryBest(e, sameLines);
  return { entry: e, improved: !before || after.best < before.best - 0.0005, best: after.best };
}
// Board rows from raw entries: best per driver (case-insensitive), ranked,
// with gap to the car ahead and to P1. Tokens never appear in the output.
// nr(session) = its lines were not recorded: the row says so (nr) when its best is one (day one)
export function rankBoard(entries, keep, nr) {
  const byName = new Map();
  for (const e of entries) {
    const b = entryBest(e, keep); if (!b) continue;
    const kept = Object.values(e.sessions || {}).filter((s) => s && (!keep || keep(s)));
    const runs = kept.reduce((n, s) => n + (s.runs || 0), 0);
    const updated = Math.max(...kept.map((s) => s.at || 0));
    const row = { driver: e.driver, car: e.car || "", best: b.best, runs, updated, sid: b.sid || null, sectors: b.sectors || [] };
    if (nr && nr(e.sessions[b.sess])) row.nr = true;
    const k = (e.driver || "").toLowerCase();
    const have = byName.get(k);
    if (!have) byName.set(k, row);
    else { have.runs += row.runs; have.updated = Math.max(have.updated, row.updated);
      if (row.best < have.best) { Object.assign(have, { best: row.best, sid: row.sid, sectors: row.sectors, car: row.car || have.car }); if (row.nr) have.nr = true; else delete have.nr; } }
  }
  const rows = [...byName.values()].sort((a, b) => a.best - b.best || a.updated - b.updated);
  return rows.map((r, i) => ({ rank: i + 1, ...r,
    gapAhead: i ? +(r.best - rows[i - 1].best).toFixed(3) : null,
    gapFirst: i ? +(r.best - rows[0].best).toFixed(3) : 0 }));
}

// ---- storage-backed handler (store injected so tests can use an in-memory fake) ----
// k = "grpc/<address>" (create), "grpa/<address>" (anonymous), "grpt/<token hash>", "grpk/<code>"
async function rateOk(rl, k, max) {
  try {
    const now = Date.now();
    let rec = await rl.get(k, { type: "json" }).catch(() => null);
    if (!rec || now - rec.t0 > RATE_WIN) rec = { t0: now, n: 0 };
    rec.n++;
    await rl.setJSON(k, rec);
    return rec.n <= max;
  } catch { return true; }   // a broken limiter must never block a real post
}
const json = (o, status, headers) => Response.json(o, { status: status || 200, headers: headers || {} });
const err = (msg, status) => new Response(msg, { status });
// writes must be JSON (a cross-site text/plain "simple" POST, which skips the CORS preflight,
// is refused) and at most cap bytes — read in chunks, so a chunked body can't run past it
async function readBody(req, cap) {
  if (!/^application\/json\b/i.test(req.headers.get("content-type") || "")) return { notJson: true };
  const len = +(req.headers.get("content-length") || 0);
  if (len > cap) return { tooBig: true };
  if (!req.body) return { j: null };
  const rd = req.body.getReader(), parts = []; let n = 0;
  for (;;) {
    const { done, value } = await rd.read(); if (done) break;
    n += value.length; if (n > cap) { try { await rd.cancel(); } catch {} return { tooBig: true }; }
    parts.push(value);
  }
  const all = new Uint8Array(n); let o = 0; for (const p of parts) { all.set(p, o); o += p.length; }
  try { return { j: JSON.parse(new TextDecoder().decode(all)) }; } catch { return { j: null }; }
}
// GET by code: misses are counted per client — 32^6 codes are only ~1e9, so an unlimited
// GET would let anyone walk the code space for live groups (names, members, boards)
const MISS_MAX = RATES.miss;
async function missesOver(rl, ip) {
  const rec = await rl.get("grpmiss/" + ipBucket(ip), { type: "json" }).catch(() => null);
  return !!rec && typeof rec.t0 === "number" && Date.now() - rec.t0 <= RATE_WIN && Array.isArray(rec.codes) && rec.codes.length >= MISS_MAX;
}
async function loadAll(store, prefix) {
  const { blobs } = await store.list({ prefix });
  return (await Promise.all(blobs.slice(0, 500).map((bl) => store.get(bl.key, { type: "json" }).catch(() => null)))).filter(Boolean);
}
async function lastActivity(store, code, meta) {
  const a = await store.get(code + "/a", { type: "json" }).catch(() => null);
  return (a && a.t) || (meta && meta.created) || 0;
}
const touch = (store, code, now) => store.setJSON(code + "/a", { t: now });
async function purge(store, code) {
  const { blobs } = await store.list({ prefix: code + "/" });
  await Promise.all(blobs.map((b) => store.delete(b.key).catch(() => {})));
  await store.delete(code).catch(() => {});
}
// meta if the group exists and hasn't expired (expired groups are deleted on sight)
async function getGroup(store, code, now) {
  const meta = await store.get(code, { type: "json" }).catch(() => null);
  if (!meta) return null;
  if (now - (await lastActivity(store, code, meta)) > EXPIRE_MS) { await purge(store, code); return null; }
  return meta;
}
// a phone renamed itself: its board entries follow it to the new name (merged
// into any entry it already has there, so the best still stands)
async function renameEntries(store, code, token, th, driver) {
  const { blobs } = await store.list({ prefix: code + "/l/" });
  const slot = slotOf(driver);
  for (const bl of blobs) {
    const [, , layout, s] = bl.key.split("/");
    if (s === slot) continue;
    const e = await store.get(bl.key, { type: "json" }).catch(() => null);
    if (!e || !tokOk(e.token, token, th)) continue;
    const nKey = code + "/l/" + layout + "/" + slot;
    const cur = await store.get(nKey, { type: "json" }).catch(() => null);
    if (cur && !tokOk(cur.token, token, th)) continue;   // that name's entry belongs to someone else: leave both
    const sessions = { ...((cur && cur.sessions) || {}) };
    for (const [k, v] of Object.entries(e.sessions || {}))
      if (!sessions[k] || (v && v.best < sessions[k].best)) sessions[k] = v;
    await store.setJSON(nKey, { ...e, driver, sessions, layout, token: th });
    await store.delete(bl.key);
  }
}
async function view(store, code, meta, layoutWanted, lvWanted) {
  const members = (await loadAll(store, code + "/m/"))
    .sort((a, b) => a.joined - b.joined)
    .map((m) => ({ driver: m.driver, car: m.car || "", joined: m.joined, admin: !!m.admin }));
  const entries = await loadAll(store, code + "/l/");
  const cs = coursesOf(meta), cur = cs.length ? cs[cs.length - 1] : null;
  // backward compatible: entries posted under a course's old start-cell key (before
  // the course carried its layout uid) belong to that course's board
  const fold = {};
  for (const c of cs) if (c.legacyKey && c.legacyKey !== c.key) fold[c.legacyKey] = c.key;
  const keyOf = (k) => fold[k] || k;
  const counts = {};
  for (const e of entries) if (e.layout) counts[keyOf(e.layout)] = (counts[keyOf(e.layout)] || 0) + 1;
  const layouts = Object.entries(counts).map(([key, n]) => ({ key, n })).sort((a, b) => b.n - a.n);
  const layout = (layoutWanted && LAYOUT_RE.test(layoutWanted)) ? layoutWanted
    : ((cur && cur.key) || (layouts[0] && layouts[0].key) || null);
  const sel = cs.find((c) => c.key === layout) || null;
  const onBoard = entries.filter((e) => e.layout === layout || (sel && sel.legacyKey && e.layout === sel.legacyKey));
  // one line version of it (the course's own lines first when anyone has a time on them)
  const lvs = lineVersions(onBoard, sel ? sigOfCourse(sel.course) : null, sel ? sel.setAt : 0);
  const withTimes = lvs.list.filter((x) => x.n > 0);
  const courseV = lvs.list.find((x) => x.course && x.n > 0);
  const lv = (lvWanted && VID_RE.test(lvWanted) && lvs.list.some((x) => x.v === lvWanted)) ? lvWanted
    : courseV ? courseV.v : (withTimes[0] ? withTimes[0].v : (lvs.list[0] ? lvs.list[0].v : "0"));
  // day one (leaderboard.mjs softMain): one recorded version → the unrecorded times ranked in it, tagged
  const rec = lvs.list.filter((x) => x.v !== "0" && x.n > 0), z = lvs.list.find((x) => x.v === "0" && x.n > 0);
  const main = z && rec.length === 1 && (!lvWanted || lvWanted === "0" || lvWanted === rec[0].v || lv === "0") ? rec[0].v : null;
  const board = main ? rankBoard(onBoard, (s) => lvs.of(s) === main || lvs.of(s) === "0", (s) => lvs.of(s) === "0")
    : rankBoard(onBoard, (s) => lvs.of(s) === lv);
  const lineList = main ? lvs.list.filter((x) => x.v !== "0").map((x) => (x.v === main ? { ...x, n: board.length, nr: board.filter((r) => r.nr).length } : x)) : lvs.list;
  return { code, name: meta.name, created: meta.created, updated: await lastActivity(store, code, meta),
    course: cur ? cur.course : null, courseKey: cur ? cur.key : null, courseRev: meta.courseRev || 0,
    courses: cs.map((c) => ({ key: c.key, name: (c.course && c.course.track) || "", mode: (c.course && c.course.mode) || "loop",
      layoutUid: (c.course && c.course.layoutUid) || null, setAt: c.setAt || 0, rev: c.rev || 0, current: c === cur,
      n: counts[c.key] || 0 })),
    layoutCourse: sel && sel !== cur ? sel.course : null,   // the picked course's bundle (the current one is `course`)
    members, layout, layouts, board, count: board.length, lv: main || lv, lineVersions: lineList };
}

export async function handle(req, context, getStore) {
  const store = getStore("groups");
  const url = new URL(req.url);
  const parts = url.pathname.split("/").filter(Boolean);   // ["api","group",code?,action?]
  const now = Date.now();
  const ip = (context && context.ip) || req.headers.get("x-nf-client-connection-ip") || "unknown";
  const rl = getStore("ratelimit");

  if (parts.length === 2) {   // POST /api/group — create
    if (req.method !== "POST") return err("method not allowed", 405);
    if (!(await rateOk(rl, "grpc/" + ipBucket(ip), RATES.create))) return err("too many groups — try later", 429);
    const { j, tooBig, notJson } = await readBody(req, LIMITS.body);
    if (notJson) return err("send JSON", 415);
    if (tooBig) return err("too large", 413);
    const name = clean(j && j.name, LIMITS.groupName);
    if (!name || !j || !validName(j.driver) || typeof j.token !== "string" || !TOKEN_RE.test(j.token) || !validCar(j.car))
      return err("bad group", 400);
    let code = null;
    for (let i = 0; i < 8 && !code; i++) {
      const c = genCode();
      if (!(await store.get(c, { type: "json" }).catch(() => null))) code = c;
    }
    if (!code) return err("try again", 503);
    // 32 symbols (the old 31-symbol alphabet with `& 31` put "undefined" into 1 in 32 positions)
    const adminToken = [...crypto.getRandomValues(new Uint8Array(20))].map((b) => "abcdefghijkmnpqrstuvwxyz23456789"[b & 31]).join("");
    const meta = { name, created: now, adminToken: await hashTok(adminToken), course: null, courseKey: null, courseRev: 0 };
    await store.setJSON(code, meta);
    const driver = j.driver.trim();
    await store.setJSON(code + "/m/" + slotOf(driver), { driver, car: j.car ? clean(j.car, 24) : "", token: await hashTok(j.token), joined: now, admin: true });
    await touch(store, code, now);
    return json({ code, adminToken, group: await view(store, code, meta) });
  }

  const code = normCode(parts[2]);
  if (!code) return err("bad code", 400);
  const action = parts[3] || "";

  const notFound = async () => {
    try {   // count the miss — DISTINCT codes only: a phone polling its own expired group
      // (every 30 s) must not lock out everyone behind the venue's shared IP
      const k = "grpmiss/" + ipBucket(ip);
      let rec = await rl.get(k, { type: "json" }).catch(() => null);
      if (!rec || typeof rec.t0 !== "number" || now - rec.t0 > RATE_WIN || !Array.isArray(rec.codes)) rec = { t0: now, codes: [] };
      if (!rec.codes.includes(code)) { rec.codes.push(code); rec.n = rec.codes.length; await rl.setJSON(k, rec); }
    } catch {}
    return err("group not found (codes expire 14 days after the last activity)", 404);
  };
  // Paused for guessing codes: every address behind the venue's Wi-Fi shares the pause, so
  // a phone that PROVES it is a member of this group (its token on its member slot — the
  // phone already knew the code, so this leaks nothing) is let through: someone guessing
  // codes on the same network can't lock the group out of its own board.
  const locked = await missesOver(rl, ip);
  const memberProof = async (driver, token) => {
    if (!validName(driver) || typeof token !== "string" || !TOKEN_RE.test(token)) return false;
    const m = await store.get(code + "/m/" + slotOf(driver.trim()), { type: "json" }).catch(() => null);
    return !!m && tokOk(m.token, token, await hashTok(token));
  };
  const paused = () => err("too many wrong codes — try later", 429);
  const anonOk = () => rateOk(rl, "grpa/" + ipBucket(ip), RATES.anon);
  const tokenOk = (th) => rateOk(rl, "grpt/" + th.slice(3, 35), RATES.token);
  const busy = () => err("too many requests — try later", 429);

  if (req.method === "GET" && !action) {
    if (parts.length > 3) return err("not found", 404);
    if (locked) {   // the app sends its member proof on every GET (x-rl-driver / x-rl-token)
      let d = ""; try { d = decodeURIComponent(req.headers.get("x-rl-driver") || ""); } catch { d = ""; }
      if (!(await memberProof(d, req.headers.get("x-rl-token") || ""))) return paused();
    }
    const meta = await getGroup(store, code, now);
    if (!meta) return notFound();
    return json(await view(store, code, meta, url.searchParams.get("layout"), url.searchParams.get("lv")), 200, { "cache-control": "no-store" });
  }

  if (!["join", "course", "lap", "leave"].includes(action)) return err("not found", 404);
  if ((action === "course" && req.method !== "PUT") || (action !== "course" && req.method !== "POST"))
    return err("method not allowed", 405);
  if (parts.length > 4) return err("not found", 404);
  const { j, tooBig, notJson } = await readBody(req, action === "course" ? LIMITS.courseBody : LIMITS.body);
  if (notJson) return err("send JSON", 415);
  if (tooBig) return err("too large", 413);
  if (!j || typeof j !== "object" || Array.isArray(j)) return err("bad request", 400);
  const adminOk = async (m) => !!m && typeof j.adminToken === "string" && ADMIN_RE.test(j.adminToken) && tokOk(m.adminToken, j.adminToken, await hashTok(j.adminToken));
  if (locked) {
    const ok = action === "course" ? await adminOk(await store.get(code, { type: "json" }).catch(() => null)) : await memberProof(j.driver, j.token);
    if (!ok) return paused();
  }
  const meta = await getGroup(store, code, now);
  if (!meta) { if (!(await anonOk())) return busy(); return notFound(); }

  if (action === "course") {
    if (!(await adminOk(meta))) { if (!(await anonOk())) return busy(); return err("only the group's creator can set the course", 403); }
    if (!(await rateOk(rl, "grpk/" + code, RATES.course))) return busy();
    meta.adminToken = await hashTok(j.adminToken);   // a legacy raw admin token is rewritten as its hash
    const course = shapeCourse(j.course);
    if (!course) return err("not a course (needs a start line)", 400);
    // added to the group's courses (or updated in place) and made current; entries older
    // phones posted under its start-cell key stay on its board (legacyKey)
    addCourse(meta, course, now);
    await store.setJSON(code, meta);
    await touch(store, code, now);
    return json({ ok: true, courseKey: meta.courseKey, courseRev: meta.courseRev, courses: meta.courses.length });
  }

  if (typeof j.token !== "string" || !TOKEN_RE.test(j.token)) { if (!(await anonOk())) return busy(); return err("bad token", 400); }
  const th = await hashTok(j.token);
  const isMine = (stored) => tokOk(stored, j.token, th);

  if (action === "leave") {
    // fast path: the phone says its name (its member slot); else (older phones) every
    // member is checked — anonymous until a member matches, so that costs the address
    const mKey = validName(j.driver) ? code + "/m/" + slotOf(j.driver.trim()) : null;
    const m0 = mKey ? await store.get(mKey, { type: "json" }).catch(() => null) : null;
    if (m0 && isMine(m0.token)) { if (!(await tokenOk(th))) return busy(); }
    else if (!(await anonOk())) return busy();
    const mine = (await store.list({ prefix: code + "/m/" })).blobs;
    for (const bl of mine) {
      const m = bl.key === mKey ? m0 : await store.get(bl.key, { type: "json" }).catch(() => null);
      if (m && isMine(m.token)) await store.delete(bl.key);
    }
    await touch(store, code, now);
    return json({ ok: true });
  }

  if (!validName(j.driver)) { if (!(await anonOk())) return busy(); return err("bad driver name", 400); }
  const driver = j.driver.trim();
  const mKey = code + "/m/" + slotOf(driver);
  const member = await store.get(mKey, { type: "json" }).catch(() => null);
  const proven = !!member && isMine(member.token);
  // a member's writes count against its own token; anything else is anonymous (per address)
  if (proven ? !(await tokenOk(th)) : !(await anonOk())) return busy();
  if (member && !proven) return err("that name is taken in this group by another phone", 409);

  if (action === "join") {
    if (!validCar(j.car)) return err("bad car", 400);
    let prev = null;   // this phone under another name = a rename
    if (!member) {
      if (!(await tokenOk(th))) return busy();   // a new join also counts against the token
      const { blobs } = await store.list({ prefix: code + "/m/" });
      for (const bl of blobs) {
        if (bl.key === mKey) continue;
        const m = await store.get(bl.key, { type: "json" }).catch(() => null);
        if (m && isMine(m.token)) { prev = prev || m; await store.delete(bl.key); }
      }
      if (!prev && blobs.length >= LIMITS.members) return err("group is full", 409);
      if (prev) await renameEntries(store, code, j.token, th, driver);
    }
    const was = member || prev;
    await store.setJSON(mKey, { driver, car: j.car ? clean(j.car, 24) : ((was && was.car) || ""), token: th,
      joined: (was && was.joined) || now, admin: !!(was && was.admin) });
    await touch(store, code, now);
    const v = await view(store, code, meta);
    return json({ ok: true, members: v.members, group: v });
  }

  // action === "lap": membership token = permission to post
  if (!member) return err("join the group first", 403);
  if (member.token !== th) await store.setJSON(mKey, { ...member, token: th });   // legacy raw token -> hash
  // plausibility against the course this board belongs to (any of the group's courses)
  const lc = typeof j.layoutKey === "string" ? courseForKey(meta, j.layoutKey) : null;
  const bad = validateLap(j, lc && lc.course, lc && lc.key, lc && lc.legacyKey);
  if (bad) return err(bad, 400);
  const lKey = code + "/l/" + j.layoutKey + "/" + slotOf(driver);
  const cur = await store.get(lKey, { type: "json" }).catch(() => null);
  if (cur && cur.token && !isMine(cur.token)) return err("that name is taken in this group by another phone", 409);
  if (!cur) {
    const { blobs } = await store.list({ prefix: code + "/l/" });
    const lay = new Set(blobs.map((b) => b.key.split("/")[2]));
    if (!lay.has(j.layoutKey) && lay.size >= LIMITS.layouts) return err("too many layouts in this group", 409);
    if (blobs.filter((b) => b.key.split("/")[2] === j.layoutKey).length >= LIMITS.entriesPerLayout) return err("board is full", 409);
  }
  // the lines it was set on: the phone says (ls); a phone that doesn't (an older app) is timing on
  // one of the group's courses, and group courses always follow the organiser's lines — so the
  // course's lines as they are now. A layout that is no course of the group: unrecorded ("0").
  const ls = j.ls != null ? j.ls : (lc ? sigOfCourse(lc.course) : null);
  const { entry, improved, best } = mergeLap(cur, { ...j, ls, token: th, driver, car: j.car || (member && member.car) || "" }, now);
  entry.layout = j.layoutKey;
  await store.setJSON(lKey, entry);
  await touch(store, code, now);
  return json({ ok: true, improved, best });
}

// strong consistency: with the default (eventual, up to ~60 s stale) a JOIN followed by a lap
// post could read "not a member", and a burst of requests all read one old rate-limit count.
// A crash answers a plain 500 — never a stack trace.
export default async (req, context) => {
  try {
    const { getStore } = await import("@netlify/blobs");
    return await handle(req, context, (name) => getStore({ name, consistency: "strong" }));
  } catch (e) {
    console.error("group:", e);
    return new Response("server error", { status: 500 });
  }
};

export const config = { path: ["/api/group", "/api/group/*"] };
