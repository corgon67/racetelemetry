// RaceLogger — © 2026 Josh "Yoshi" Retief. All rights reserved. See LICENSE.
// Groups: everyone at the same event, on the same course, on one board.
// No accounts — a 6-character code (QR or typed) is the invite, and the
// per-install token a phone joined with is its permission to post.
//   POST /api/group                    {name, driver, token, car?}        -> {code, adminToken, group}
//   GET  /api/group/:code[?layout=k]                                      -> group view (below)
//   POST /api/group/:code/join         {driver, token, car?}              -> {ok, members, group}
//   PUT  /api/group/:code/course       {adminToken, course:<track bundle>} -> {ok, courseKey, courseRev}
//   POST /api/group/:code/lap          {driver, token, layoutKey, time, sectors?, sid?, sess?, runs?, car?}
//                                                                         -> {ok, improved, best}
//   POST /api/group/:code/leave        {token}                            -> {ok}
// group view = {code, name, created, updated, course, courseKey, courseRev,
//   members:[{driver, car, joined, admin}], layout, layouts:[{key,n}],
//   board:[{rank, driver, car, best, gapAhead, gapFirst, runs, updated, sid, sectors}], count}
// Storage: Netlify Blobs, store "groups". One blob per thing that changes
// independently, so two phones posting at once never overwrite each other:
//   CODE            meta {name, created, adminToken, course, courseKey, courseRev, courseLegacyKey?}
// Board keys: "lid-<layoutUid>" (the layout's stable id), or a legacy start-cell key
// ("-33.900x18.600xloop") from phones before layout ids; the course's old legacy key
// is read as part of the course board.
//   CODE/a          last activity {t} (groups expire 14 days after it)
//   CODE/m/<slot>   member {driver, car, token, joined}
//   CODE/l/<layout>/<slot>  board entry {driver, car, token, sessions:{sess:{best,runs,sectors,sid,at}}}
// Best-per-driver: each phone session reports its own best (re-posts from the
// same session correct it — a provisional live time replaced by the logger's
// recording); across sessions the fastest stands, so a slower day never
// overwrites a faster one. Tokens are stored but never returned.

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
  sectors: 20, body: 64 * 1024, courseBody: 1024 * 1024, outline: 5000, gates: 40, groupName: 40 };
const RATE_MAX = 600, RATE_CREATE = 12, RATE_WIN = 60 * 60 * 1000;

const isNum = (v) => typeof v === "number" && Number.isFinite(v);
export const clean = (v, max) => String(v == null ? "" : v).replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, max);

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
  if (b.sess != null && !(typeof b.sess === "string" && SESS_RE.test(b.sess))) return "bad session";
  if (b.runs != null && !(Number.isInteger(b.runs) && b.runs >= 0 && b.runs < 10000)) return "bad runs";
  if (!validCar(b.car)) return "bad car";
  return null;
}
const entryBest = (e) => {
  let best = null;
  for (const [k, s] of Object.entries((e && e.sessions) || {}))
    if (s && isNum(s.best) && (!best || s.best < best.best)) best = { ...s, sess: k };
  return best;
};
// Fold one post into a driver's board entry. Same session: replace (it's a
// correction of that session's own best). Other sessions: untouched, so the
// fastest across sessions always stands. Returns {entry, improved, best}.
export function mergeLap(cur, b, now) {
  const before = entryBest(cur);
  const e = { driver: clean(b.driver, 24), car: b.car ? clean(b.car, 24) : (cur && cur.car) || "",
    token: b.token, sessions: { ...((cur && cur.sessions) || {}) } };
  const k = b.sess || "_";
  const prev = e.sessions[k];
  const time = +b.time.toFixed(3);
  const sid = b.sid || (prev && Math.abs(prev.best - time) < 0.0005 ? prev.sid : null) || null;
  e.sessions[k] = { best: time, runs: b.runs != null ? b.runs : Math.max(1, (prev && prev.runs) || 0),
    sectors: Array.isArray(b.sectors) ? b.sectors.map((x) => (x == null ? null : +x.toFixed(3))) : (prev && Math.abs(prev.best - time) < 0.0005 ? prev.sectors : []),
    sid, at: now };
  // bounded history: drop the oldest sessions, never the best one
  const keys = Object.keys(e.sessions);
  if (keys.length > LIMITS.sessionsPerEntry) {
    const bestK = entryBest(e).sess;
    keys.filter((x) => x !== bestK).sort((a, c) => e.sessions[a].at - e.sessions[c].at)
      .slice(0, keys.length - LIMITS.sessionsPerEntry).forEach((x) => delete e.sessions[x]);
  }
  const after = entryBest(e);
  return { entry: e, improved: !before || after.best < before.best - 0.0005, best: after.best };
}
// Board rows from raw entries: best per driver (case-insensitive), ranked,
// with gap to the car ahead and to P1. Tokens never appear in the output.
export function rankBoard(entries) {
  const byName = new Map();
  for (const e of entries) {
    const b = entryBest(e); if (!b) continue;
    const runs = Object.values(e.sessions || {}).reduce((n, s) => n + (s.runs || 0), 0);
    const updated = Math.max(...Object.values(e.sessions || {}).map((s) => s.at || 0));
    const row = { driver: e.driver, car: e.car || "", best: b.best, runs, updated, sid: b.sid || null, sectors: b.sectors || [] };
    const k = (e.driver || "").toLowerCase();
    const have = byName.get(k);
    if (!have) byName.set(k, row);
    else { have.runs += row.runs; have.updated = Math.max(have.updated, row.updated);
      if (row.best < have.best) Object.assign(have, { best: row.best, sid: row.sid, sectors: row.sectors, car: row.car || have.car }); }
  }
  const rows = [...byName.values()].sort((a, b) => a.best - b.best || a.updated - b.updated);
  return rows.map((r, i) => ({ rank: i + 1, ...r,
    gapAhead: i ? +(r.best - rows[i - 1].best).toFixed(3) : null,
    gapFirst: i ? +(r.best - rows[0].best).toFixed(3) : 0 }));
}

// ---- storage-backed handler (store injected so tests can use an in-memory fake) ----
async function rateOk(rl, ip, max, kind) {
  try {
    const k = "grp" + kind + "/" + String(ip || "unknown").replace(/[^0-9a-f.:]/gi, "");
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
async function readBody(req, cap) {
  const len = +(req.headers.get("content-length") || 0);
  if (len > cap) return { tooBig: true };
  const t = await req.text();
  if (t.length > cap) return { tooBig: true };
  try { return { j: JSON.parse(t) }; } catch { return { j: null }; }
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
async function renameEntries(store, code, token, driver) {
  const { blobs } = await store.list({ prefix: code + "/l/" });
  const slot = slotOf(driver);
  for (const bl of blobs) {
    const [, , layout, s] = bl.key.split("/");
    if (s === slot) continue;
    const e = await store.get(bl.key, { type: "json" }).catch(() => null);
    if (!e || e.token !== token) continue;
    const nKey = code + "/l/" + layout + "/" + slot;
    const cur = await store.get(nKey, { type: "json" }).catch(() => null);
    if (cur && cur.token !== token) continue;   // that name's entry belongs to someone else: leave both
    const sessions = { ...((cur && cur.sessions) || {}) };
    for (const [k, v] of Object.entries(e.sessions || {}))
      if (!sessions[k] || (v && v.best < sessions[k].best)) sessions[k] = v;
    await store.setJSON(nKey, { ...e, driver, sessions, layout });
    await store.delete(bl.key);
  }
}
async function view(store, code, meta, layoutWanted) {
  const members = (await loadAll(store, code + "/m/"))
    .sort((a, b) => a.joined - b.joined)
    .map((m) => ({ driver: m.driver, car: m.car || "", joined: m.joined, admin: !!m.admin }));
  const entries = await loadAll(store, code + "/l/");
  // backward compatible: entries posted under the course's old start-cell key (before
  // the course carried its layout uid) belong to the course board
  const legacy = meta.courseLegacyKey && meta.courseLegacyKey !== meta.courseKey ? meta.courseLegacyKey : null;
  const keyOf = (k) => (legacy && k === legacy ? meta.courseKey : k);
  const counts = {};
  for (const e of entries) if (e.layout) counts[keyOf(e.layout)] = (counts[keyOf(e.layout)] || 0) + 1;
  const layouts = Object.entries(counts).map(([key, n]) => ({ key, n })).sort((a, b) => b.n - a.n);
  const layout = (layoutWanted && LAYOUT_RE.test(layoutWanted)) ? layoutWanted
    : (meta.courseKey || (layouts[0] && layouts[0].key) || null);
  const board = rankBoard(entries.filter((e) => e.layout === layout || (legacy && layout === meta.courseKey && e.layout === legacy)));
  return { code, name: meta.name, created: meta.created, updated: await lastActivity(store, code, meta),
    course: meta.course || null, courseKey: meta.courseKey || null, courseRev: meta.courseRev || 0,
    members, layout, layouts, board, count: board.length };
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
    if (!(await rateOk(rl, ip, RATE_CREATE, "c"))) return err("too many groups — try later", 429);
    const { j, tooBig } = await readBody(req, LIMITS.body);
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
    const adminToken = [...crypto.getRandomValues(new Uint8Array(20))].map((b) => "abcdefghjkmnpqrstuvwxyz23456789"[b & 31]).join("").slice(0, 20);
    const meta = { name, created: now, adminToken, course: null, courseKey: null, courseRev: 0 };
    await store.setJSON(code, meta);
    const driver = j.driver.trim();
    await store.setJSON(code + "/m/" + slotOf(driver), { driver, car: j.car ? clean(j.car, 24) : "", token: j.token, joined: now, admin: true });
    await touch(store, code, now);
    return json({ code, adminToken, group: await view(store, code, meta) });
  }

  const code = normCode(parts[2]);
  if (!code) return err("bad code", 400);
  const action = parts[3] || "";

  if (req.method === "GET" && !action) {
    const meta = await getGroup(store, code, now);
    if (!meta) return err("group not found (codes expire 14 days after the last activity)", 404);
    return json(await view(store, code, meta, url.searchParams.get("layout")), 200, { "cache-control": "no-store" });
  }

  if (!["join", "course", "lap", "leave"].includes(action)) return err("not found", 404);
  if ((action === "course" && req.method !== "PUT") || (action !== "course" && req.method !== "POST"))
    return err("method not allowed", 405);
  if (!(await rateOk(rl, ip, RATE_MAX, "w"))) return err("too many requests — try later", 429);
  const { j, tooBig } = await readBody(req, action === "course" ? LIMITS.courseBody : LIMITS.body);
  if (tooBig) return err("too large", 413);
  if (!j || typeof j !== "object") return err("bad request", 400);
  const meta = await getGroup(store, code, now);
  if (!meta) return err("group not found (codes expire 14 days after the last activity)", 404);

  if (action === "course") {
    if (typeof j.adminToken !== "string" || !ADMIN_RE.test(j.adminToken) || j.adminToken !== meta.adminToken)
      return err("only the group's creator can set the course", 403);
    const course = shapeCourse(j.course);
    if (!course) return err("not a course (needs a start line)", 400);
    meta.course = course; meta.courseKey = courseKeyOf(course); meta.courseRev = (meta.courseRev || 0) + 1;
    // entries older phones posted under the course's start-cell key stay on its board
    meta.courseLegacyKey = meta.courseKey !== legacyKeyOf(course) ? legacyKeyOf(course) : null;
    await store.setJSON(code, meta);
    await touch(store, code, now);
    return json({ ok: true, courseKey: meta.courseKey, courseRev: meta.courseRev });
  }

  if (typeof j.token !== "string" || !TOKEN_RE.test(j.token)) return err("bad token", 400);

  if (action === "leave") {
    const mine = (await store.list({ prefix: code + "/m/" })).blobs;
    for (const bl of mine) {
      const m = await store.get(bl.key, { type: "json" }).catch(() => null);
      if (m && m.token === j.token) await store.delete(bl.key);
    }
    await touch(store, code, now);
    return json({ ok: true });
  }

  if (!validName(j.driver)) return err("bad driver name", 400);
  const driver = j.driver.trim();
  const mKey = code + "/m/" + slotOf(driver);
  const member = await store.get(mKey, { type: "json" }).catch(() => null);
  if (member && member.token !== j.token) return err("that name is taken in this group by another phone", 409);

  if (action === "join") {
    if (!validCar(j.car)) return err("bad car", 400);
    let prev = null;   // this phone under another name = a rename
    if (!member) {
      const { blobs } = await store.list({ prefix: code + "/m/" });
      for (const bl of blobs) {
        if (bl.key === mKey) continue;
        const m = await store.get(bl.key, { type: "json" }).catch(() => null);
        if (m && m.token === j.token) { prev = prev || m; await store.delete(bl.key); }
      }
      if (!prev && blobs.length >= LIMITS.members) return err("group is full", 409);
      if (prev) await renameEntries(store, code, j.token, driver);
    }
    const was = member || prev;
    await store.setJSON(mKey, { driver, car: j.car ? clean(j.car, 24) : ((was && was.car) || ""), token: j.token,
      joined: (was && was.joined) || now, admin: !!(was && was.admin) });
    await touch(store, code, now);
    const v = await view(store, code, meta);
    return json({ ok: true, members: v.members, group: v });
  }

  // action === "lap": membership token = permission to post
  if (!member) return err("join the group first", 403);
  const bad = validateLap(j, meta.course, meta.courseKey, meta.courseLegacyKey);
  if (bad) return err(bad, 400);
  const lKey = code + "/l/" + j.layoutKey + "/" + slotOf(driver);
  const cur = await store.get(lKey, { type: "json" }).catch(() => null);
  if (cur && cur.token && cur.token !== j.token) return err("that name is taken in this group by another phone", 409);
  if (!cur) {
    const { blobs } = await store.list({ prefix: code + "/l/" });
    const lay = new Set(blobs.map((b) => b.key.split("/")[2]));
    if (!lay.has(j.layoutKey) && lay.size >= LIMITS.layouts) return err("too many layouts in this group", 409);
    if (blobs.filter((b) => b.key.split("/")[2] === j.layoutKey).length >= LIMITS.entriesPerLayout) return err("board is full", 409);
  }
  const { entry, improved, best } = mergeLap(cur, { ...j, driver, car: j.car || (member && member.car) || "" }, now);
  entry.layout = j.layoutKey;
  await store.setJSON(lKey, entry);
  await touch(store, code, now);
  return json({ ok: true, improved, best });
}

export default async (req, context) => {
  const { getStore } = await import("@netlify/blobs");
  return handle(req, context, getStore);
};

export const config = { path: ["/api/group", "/api/group/*"] };
