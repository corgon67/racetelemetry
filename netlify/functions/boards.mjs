// RaceLogger — © 2026 Josh "Yoshi" Retief. All rights reserved. See LICENSE.
// PUBLIC BOARDS — per-car lap boards per track, and a VERIFIED drag board (Dragy-style).
// No accounts: the same anonymous per-install token the groups / venue boards use, stored
// only as a salted hash. Every entry is opt-in from the phone (it shows exactly what is sent).
//
//   POST   /api/boards/lap    {board, name, car, time, lapM, trackLen?, cc?, sid?, token}
//   POST   /api/boards/drag   {metric, name, car, time, trap?, timeC?, rollout, slope, q, verified:true, cc?, token}
//          -> {ok, improved, pid}      pid = this entry's public id (the phone keeps it to find / delete it)
//   GET    /api/boards/lap/:board?cls=&make=&model=&period=month|all
//   GET    /api/boards/drag/:metric?cc=&cls=&make=&model=&period=month|all
//          -> {top:[best per driver+car], count}
//   DELETE /api/boards        {token, pid?}   one entry (pid) or every entry of this phone
//
// board = "osm-<w|r|n><id>" (a layout taken from the OpenStreetMap track database: everyone on
// that circuit lands on the same board) or the venue key "lid-<layoutUid>" (same key the venue
// boards use). One blob per (board, phone, car): best time ever + best this month.
//
// Plausibility (club-trust — the server can't see the run, it can refuse what's impossible):
//  laps: 5 s … 1 h; average speed ≤ 70 m/s and ≥ 3 m/s over the lap length; the lap length must
//   agree (±30 %) with the circuit length the database gives and — once a board has 3+ entries —
//   with the median length on the board (one liar can't move it).
//  drag: VERIFIED only — the facts the app verified on (≥ 23.5 fixes/s, no hole > 0.2 s, ≥ 6 sats,
//   speed accuracy ≤ 0.5 m/s, position ≤ 2.5 m, slope within ±2 %) must be sent and must pass;
//   time ≥ what 2 g (1.5 g above 100 km/h) allows; trap speed consistent with ET over the distance;
//   the level-ground time consistent with the slope.
// Abuse: JSON only, 4 kB body cap (read capped), posts per hour per address (IPv6 /64) and per
// phone, entries per board, cars per phone per board, strict character sets (no markup).
import { hashTok, ipBucket } from "./leaderboard.mjs";
import { rid, same } from "./session.mjs";

export const BD_LIMITS = { body: 4 * 1024, ipPerHour: 60, tokPerHour: 20, perBoard: 2000, carsPerBoard: 3, ownMax: 200, top: 50 };
const RATE_WIN = 60 * 60 * 1000;
const G = 9.80665, KMH = 1 / 3.6, MPH = 0.44704, FT = 0.3048;
// the drag metrics on the board (keys = the app's 38-performance.js result keys)
export const DRAG = {
  "0-100kmh":   { kind: "speed", from: 0, to: 100 * KMH, gmax: 2.0, tmax: 40 },
  "0-60mph":    { kind: "speed", from: 0, to: 60 * MPH, gmax: 2.0, tmax: 40 },
  "100-200kmh": { kind: "speed", from: 100 * KMH, to: 200 * KMH, gmax: 1.5, tmax: 60 },
  "eighth":     { kind: "dist", d: 660 * FT, gmax: 2.0, tmax: 45 },
  "quarter":    { kind: "dist", d: 1320 * FT, gmax: 2.0, tmax: 60 },
};
export const VERIFY = { rate: 23.5, gap: 0.2, sats: 6, sAcc: 0.5, ha: 2.5, slope: 0.02 };
const NAME_RE = /^[\p{L}\p{N} .'_-]{1,24}$/u;
const CAR_RE = /^[\p{L}\p{N} .'+\/_-]{1,32}$/u;
const CLASSES = ["stock", "modified", "race"], DRIVES = ["fwd", "rwd", "awd"];
export const BOARD_RE = /^(?:osm-[nwr][0-9]{1,12}|lid-[a-z0-9]{4,40})$/;
const CC_RE = /^[A-Z]{2}$/;
const TOK_RE = /^[0-9a-f]{16,64}$/;

const num = (x) => typeof x === "number" && Number.isFinite(x);
export const slug = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "");
const ym = (t) => { const d = new Date(t); return d.getUTCFullYear() * 100 + d.getUTCMonth() + 1; };
const bad = (msg, status = 400) => new Response(msg, { status });

// ---- body: JSON only, capped while reading ----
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
// ---- rate limits (fixed hourly window; a broken limiter never blocks a real post) ----
async function bump(getStore, k, lim) {
  try {
    const rl = getStore("ratelimit"), now = Date.now();
    let rec = await rl.get(k, { type: "json" }).catch(() => null);
    if (!rec || typeof rec.t0 !== "number" || now - rec.t0 > RATE_WIN) rec = { t0: now, n: 0 };
    rec.n++;
    await rl.setJSON(k, rec);
    return rec.n <= lim;
  } catch { return true; }
}
const clientIp = (req, context) => ipBucket((context && context.ip) || req.headers.get("x-nf-client-connection-ip"));

// ---- validation (pure; exported for the tests) ----
export function validCar(c) {
  if (!c || typeof c !== "object" || Array.isArray(c)) return null;
  const make = typeof c.make === "string" ? c.make.trim() : "", model = typeof c.model === "string" ? c.model.trim() : "";
  if (!CAR_RE.test(make) || !CAR_RE.test(model)) return null;
  const cls = c.cls == null || c.cls === "" ? "stock" : c.cls;
  if (!CLASSES.includes(cls)) return null;
  const drive = c.drive == null || c.drive === "" ? null : c.drive;
  if (drive != null && !DRIVES.includes(drive)) return null;
  let kw = null;
  if (c.kw != null && c.kw !== "") { if (!num(c.kw) || c.kw < 1 || c.kw > 2500) return null; kw = Math.round(c.kw); }
  return { make, model, cls, drive, kw };
}
function common(b) {
  if (!b || typeof b !== "object" || Array.isArray(b)) return "bad entry";
  if (typeof b.token !== "string" || !TOK_RE.test(b.token)) return "bad token";
  if (typeof b.name !== "string" || !NAME_RE.test(b.name.trim())) return "bad name";
  if (!validCar(b.car)) return "bad car";
  if (!num(b.time)) return "bad time";
  if (b.cc != null && (typeof b.cc !== "string" || !CC_RE.test(b.cc))) return "bad country";
  return null;
}
// a lap entry: null = ok, else the reason
export function validateLap(b, medianLapM) {
  const e = common(b); if (e) return e;
  if (typeof b.board !== "string" || !BOARD_RE.test(b.board)) return "bad board";
  if (b.time < 5 || b.time > 3600) return "implausible time";
  if (!num(b.lapM) || b.lapM < 100 || b.lapM > 100000) return "bad lap length";
  if (b.time < b.lapM / 70) return "implausible time (faster than 70 m/s average)";
  if (b.time > b.lapM / 3) return "implausible time (slower than 3 m/s average)";
  if (b.trackLen != null) {
    if (!num(b.trackLen) || b.trackLen < 100 || b.trackLen > 100000) return "bad track length";
    if (b.lapM < b.trackLen * 0.7 || b.lapM > b.trackLen * 1.3) return "lap length doesn't match the circuit";
  }
  if (/^osm-/.test(b.board) && b.trackLen == null) return "bad track length";
  if (medianLapM && (b.lapM < medianLapM * 0.7 || b.lapM > medianLapM * 1.3)) return "lap length doesn't match this board";
  if (b.sid != null && (typeof b.sid !== "string" || !/^[a-z0-9]{1,32}$/.test(b.sid))) return "bad trace id";
  return null;
}
// a drag entry: null = ok, else the reason
export function validateDrag(b) {
  const e = common(b); if (e) return e;
  const M = typeof b.metric === "string" && Object.prototype.hasOwnProperty.call(DRAG, b.metric) ? DRAG[b.metric] : null;
  if (!M) return "bad metric";
  if (b.verified !== true) return "only VERIFIED runs";
  const q = b.q;
  if (!q || typeof q !== "object" || Array.isArray(q)) return "verification facts missing";
  if (!num(q.rate) || q.rate < VERIFY.rate || q.rate > 100) return "not verified: GPS rate";
  if (!num(q.gap) || q.gap < 0 || q.gap > VERIFY.gap) return "not verified: GPS gap";
  if (q.sats != null && (!num(q.sats) || q.sats < VERIFY.sats || q.sats > 99)) return "not verified: satellites";
  if (!num(q.sAcc) || q.sAcc < 0 || q.sAcc > VERIFY.sAcc) return "not verified: speed accuracy";
  if (q.ha != null && (!num(q.ha) || q.ha < 0 || q.ha > VERIFY.ha)) return "not verified: position accuracy";
  if (!num(b.slope) || Math.abs(b.slope) > VERIFY.slope) return "not verified: slope";
  if (typeof b.rollout !== "boolean") return "rollout missing";
  const t = b.time;
  if (t > M.tmax) return "implausible time";
  let aAvg;
  if (M.kind === "speed") {
    const dv = M.to - M.from;
    if (t < dv / (M.gmax * G)) return "implausible time (faster than physics allows)";
    aAvg = dv / t;
    if (b.trap != null) return "no trap speed on a speed run";
  } else {
    if (t < Math.sqrt(2 * M.d / (M.gmax * G))) return "implausible time (faster than physics allows)";
    if (!num(b.trap)) return "trap speed missing";
    const avg = M.d / t;
    if (b.trap > 150 || b.trap < avg * 0.95 || b.trap > avg * 2.2) return "trap speed doesn't match the time";
    aAvg = 2 * M.d / (t * t);
  }
  if (b.timeC != null) {
    if (!num(b.timeC)) return "bad level time";
    const allow = 1.5 * G * Math.abs(b.slope) / Math.max(aAvg, 0.5) + 0.01;
    if (Math.abs(b.timeC - t) / t > allow) return "level-ground time doesn't match the slope";
  }
  return null;
}

// the public view of an entry (no token, no internal keys)
function pub(rec) {
  const { tok, mon, ...e } = rec;
  return e;
}
function matches(e, f) {
  if (f.cls && e.car.cls !== f.cls) return false;
  if (f.make && slug(e.car.make) !== f.make) return false;
  if (f.model && slug(e.car.model) !== f.model) return false;
  return true;
}
const median = (a) => { if (!a.length) return 0; const s = a.slice().sort((x, y) => x - y); return s[s.length >> 1]; };

async function readBoard(store, prefix) {
  const { blobs } = await store.list({ prefix });
  const got = await Promise.all(blobs.slice(0, BD_LIMITS.perBoard).map((bl) => store.get(bl.key, { type: "json" }).catch(() => null)));
  return got.filter((e) => e && num(e.time) && e.car);
}

export async function handle(req, context, getStore) {
  const store = getStore("boards");
  const url = new URL(req.url);
  const parts = url.pathname.split("/").filter(Boolean);   // ["api","boards",kind?,id?]
  const kind = parts[2];

  if (req.method === "POST" || req.method === "DELETE") {
    if (req.method === "POST" ? (parts.length !== 3 || (kind !== "lap" && kind !== "drag")) : parts.length !== 2) return bad("not found", 404);
    const { j: b, bad: rb } = await readJson(req, BD_LIMITS.body);
    if (rb === 415) return bad("send JSON", 415);
    if (rb === 413) return bad("too large", 413);
    if (!(await bump(getStore, "bd/ip/" + clientIp(req, context), BD_LIMITS.ipPerHour))) return bad("too many posts — try later", 429);
    if (!b || typeof b.token !== "string" || !TOK_RE.test(b.token)) return bad("bad token");
    const th = await hashTok(b.token), h16 = th.slice(3, 19);
    if (!(await bump(getStore, "bd/tk/" + h16, BD_LIMITS.tokPerHour))) return bad("too many posts from this phone — try later", 429);
    const ownK = "own/" + h16;
    const own = (await store.get(ownK, { type: "json" }).catch(() => null)) || { keys: [] };
    if (!Array.isArray(own.keys)) own.keys = [];

    if (req.method === "DELETE") {
      if (b.pid != null && (typeof b.pid !== "string" || !/^[a-z0-9]{10}$/.test(b.pid))) return bad("bad id");
      let n = 0; const keep = [];
      for (const k of own.keys) {
        const rec = await store.get(k, { type: "json" }).catch(() => null);
        if (!rec) continue;
        if (!same(rec.tok, th)) { keep.push(k); continue; }       // never someone else's
        if (b.pid && rec.pid !== b.pid) { keep.push(k); continue; }
        await store.delete(k); n++;
      }
      if (keep.length) await store.setJSON(ownK, { keys: keep }); else await store.delete(ownK);
      return Response.json({ ok: true, deleted: n });
    }

    const car = validCar(b.car);
    let prefix, why;
    if (kind === "lap") {
      if (typeof b.board !== "string" || !BOARD_RE.test(b.board)) return bad("bad board");
      prefix = "lap/" + b.board + "/";
      why = validateLap(b, 0);
      if (!why) {
        const ex = await readBoard(store, prefix);
        if (ex.length >= 3) why = validateLap(b, median(ex.map((e) => e.lapM).filter(num)));
      }
    } else {
      why = validateDrag(b);
      prefix = "drag/" + b.metric + "/" + (b.cc || "XX") + "/";
    }
    if (why) return bad(why);
    const slot = prefix + h16 + "-" + (slug(car.make) + "-" + slug(car.model)).slice(0, 60);
    const cur = await store.get(slot, { type: "json" }).catch(() => null);
    if (cur && !same(cur.tok, th)) return bad("slot taken", 409);   // a hash-prefix collision: astronomically unlikely
    if (!cur) {
      const { blobs } = await store.list({ prefix });
      if (blobs.length >= BD_LIMITS.perBoard) return bad("board is full", 409);
      if (blobs.filter((x) => x.key.startsWith(prefix + h16 + "-")).length >= BD_LIMITS.carsPerBoard) return bad("too many cars from this phone on this board", 409);
      if (own.keys.length >= BD_LIMITS.ownMax) return bad("too many entries from this phone", 409);
    }
    const now = Date.now(), m = ym(now);
    const entry = {
      pid: cur ? cur.pid : rid(10), name: b.name.trim(), car, time: +b.time.toFixed(3), date: now, cc: b.cc || null,
    };
    if (kind === "lap") Object.assign(entry, { lapM: Math.round(b.lapM), sid: b.sid || null });
    else Object.assign(entry, {
      metric: b.metric, trap: b.trap != null ? +b.trap.toFixed(2) : null, timeC: b.timeC != null ? +b.timeC.toFixed(3) : null,
      rollout: b.rollout, slope: +b.slope.toFixed(4), verified: true,
      q: { rate: +b.q.rate.toFixed(1), gap: +b.q.gap.toFixed(3), sats: b.q.sats != null ? Math.round(b.q.sats) : null, sAcc: +b.q.sAcc.toFixed(2), ha: b.q.ha != null ? +b.q.ha.toFixed(2) : null },
    });
    const better = !cur || entry.time < cur.time;
    const monBetter = !cur || !cur.mon || cur.mon.ym !== m || entry.time < cur.mon.time;
    if (!better && !monBetter) return Response.json({ ok: true, improved: false, best: cur.time, pid: cur.pid });
    const base = better ? entry : pub(cur);
    const mon = monBetter ? { ...entry, ym: m } : cur.mon;
    await store.setJSON(slot, { ...base, tok: th, mon });
    if (!own.keys.includes(slot)) { own.keys.push(slot); await store.setJSON(ownK, own); }
    return Response.json({ ok: true, improved: better, month: monBetter, pid: entry.pid });
  }

  if (req.method === "GET") {
    if (parts.length !== 4 || (kind !== "lap" && kind !== "drag")) return bad("not found", 404);
    let id = ""; try { id = decodeURIComponent(parts[3]); } catch { id = ""; }
    const sp = url.searchParams;
    const f = { cls: sp.get("cls") || "", make: slug(sp.get("make")).slice(0, 40), model: slug(sp.get("model")).slice(0, 40) };
    if (f.cls && !CLASSES.includes(f.cls)) return bad("bad class");
    const period = sp.get("period") === "month" ? "month" : "all";
    let prefix;
    if (kind === "lap") { if (!BOARD_RE.test(id)) return bad("bad board"); prefix = "lap/" + id + "/"; }
    else {
      if (!Object.prototype.hasOwnProperty.call(DRAG, id)) return bad("bad metric");
      const cc = sp.get("cc") || "";
      if (cc && !CC_RE.test(cc)) return bad("bad country");
      prefix = "drag/" + id + "/" + (cc ? cc + "/" : "");
    }
    const m = ym(Date.now());
    const all = (await readBoard(store, prefix))
      .map((r) => (period === "month" ? (r.mon && r.mon.ym === m ? pub(r.mon) : null) : pub(r)))
      .filter((e) => e && num(e.time) && e.car && matches(e, f));
    all.forEach((e) => { delete e.ym; });
    all.sort((a, b) => a.time - b.time || a.date - b.date);
    return Response.json({ top: all.slice(0, BD_LIMITS.top), count: all.length, period },
      { headers: { "cache-control": "public, max-age=30" } });
  }

  return bad("method not allowed", 405);
}

export default async (req, context) => {
  try {
    const { getStore } = await import("@netlify/blobs");
    return await handle(req, context, (name) => getStore({ name, consistency: "strong" }));
  } catch (e) {
    console.error("boards:", e);
    return new Response("server error", { status: 500 });
  }
};

export const config = { path: ["/api/boards", "/api/boards/*"] };
