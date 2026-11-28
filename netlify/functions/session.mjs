// RaceLogger — © 2026 Josh "Yoshi" Retief. All rights reserved. See LICENSE.
// RaceLogger share backend — one function, blob in / blob out.
//   POST   /api/session       body = session/track bundle JSON  -> { id }
//   GET    /api/session/:id                                     -> the bundle JSON
//   DELETE /api/session/:id   body = { token }                  -> { ok }
// Storage: Netlify Blobs, store "sessions". Ids are 80-bit random strings.
// Every upload carries the uploader's per-install token (never returned on
// GET, stored only as a salted SHA-256 — see hashTok) so only that phone can
// revoke the link. Bodies are shape-checked and
// size-capped; uploads are rate-limited (per phone, per address, site-wide —
// UPLOAD_LIMITS) so an open endpoint can't be used to run up the storage bill.

const MAX_BODY = 6 * 1024 * 1024;        // Netlify sync functions cap near 6 MB anyway
// Upload limits per hour. A group day puts every phone behind ONE public address (venue
// Wi-Fi, a hotspot, carrier NAT) and every END uploads that session, so the per-address limit
// is sized for a venue (7+ drivers ENDing after every heat, plus share links), and each phone
// (install token) has its own smaller one so a single phone stuck in a retry loop can't use up
// the venue's. The token is self-chosen, so it is never the only limit: the per-address one
// bounds a single abuser, the site-wide one bounds the storage bill.
export const UPLOAD_LIMITS = { perToken: 30, perIp: 120, site: 400 };
const RATE_WIN = 60 * 60 * 1000;
const MAX_SAMPLES = 300000;              // samples per stored bundle, all arrays together
// 32 symbols = 5 bits each. (It was 31 symbols with `& 31`, so 1 in 32 characters came
// out as "undefined": ids grew to 24-40+ chars and the >32-char ones never loaded.)
export const ALPHA = "abcdefghijkmnpqrstuvwxyz23456789";
export const ID_RE = /^[a-z0-9]{1,80}$/;   // GET/DELETE accept the long ids the old bug made

export const rid = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map(b => ALPHA[b & 31]).join("");
const isNum = (v) => typeof v === "number" && Number.isFinite(v);
// strings and numbers only: String() of a deeply nested array recurses until the stack blows
const clean = (v, max) => (typeof v === "string" || typeof v === "number" ? String(v) : "").replace(/[\u0000-\u001f<>]/g, "").slice(0, max);

// Tokens at rest: salted SHA-256 "h1:<hex>" (salt = env RL_TOKEN_SALT, set once per
// deployment); a link uploaded before that (raw token in its metadata) still verifies.
const SALT = (typeof process !== "undefined" && process.env && process.env.RL_TOKEN_SALT) || "racelogger-token-v1";
export async function hashTok(t) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(SALT + ":" + String(t)));
  return "h1:" + [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// constant-time string compare (token hashes / legacy raw tokens)
export function same(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  let d = a.length ^ b.length;
  for (let i = 0, n = Math.max(a.length, b.length); i < n; i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}
// The client address Netlify vouches for: context.ip (set by the platform; the
// x-nf-client-connection-ip header is Netlify's own, overwritten at the edge —
// x-forwarded-for is client-controlled and never read). IPv6 is bucketed per /64: one
// home/phone connection gets a whole /64, so per-address limits would be free to dodge.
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
const clientIp = (req, context) => (context && context.ip) || req.headers.get("x-nf-client-connection-ip") || "unknown";
async function bump(rl, k, max, now) {
  let rec = await rl.get(k, { type: "json" }).catch(() => null);
  if (!rec || !isNum(rec.t0) || now - rec.t0 > RATE_WIN) rec = { t0: now, n: 0 };
  rec.n++;
  await rl.setJSON(k, rec);
  return rec.n <= max;
}
async function rateOk(req, context, getStore, token) {
  try {
    const rl = getStore("ratelimit"), now = Date.now();
    // in order, and a refusal stops there: an over-limit phone doesn't eat the venue's budget
    if (token && !(await bump(rl, "tok/" + (await hashTok(token)).slice(3, 35), UPLOAD_LIMITS.perToken, now))) return false;
    if (!(await bump(rl, "ip/" + ipBucket(clientIp(req, context)), UPLOAD_LIMITS.perIp, now))) return false;
    return await bump(rl, "all/session", UPLOAD_LIMITS.site, now);
  } catch { return true; }   // a broken limiter must never block a real upload
}
// writes must be JSON: a cross-site "simple" POST (text/plain, no CORS preflight) is refused,
// so another web page can't make its visitors' browsers upload / delete for it
export const jsonType = (req) => /^application\/json\b/i.test(req.headers.get("content-type") || "");
// read at most cap bytes (a chunked body has no content-length to check up front)
export async function readCapped(req, cap) {
  const len = +(req.headers.get("content-length") || 0);
  if (len > cap) return null;
  if (!req.body) return "";
  const rd = req.body.getReader(), parts = [];
  let n = 0;
  for (;;) {
    const { done, value } = await rd.read();
    if (done) break;
    n += value.length;
    if (n > cap) { try { await rd.cancel(); } catch {} return null; }
    parts.push(value);
  }
  const all = new Uint8Array(n); let o = 0;
  for (const p of parts) { all.set(p, o); o += p.length; }
  return new TextDecoder().decode(all);
}

// Strip a bundle down to the fields the app reads, with sane types. Returns
// null when it is not a RaceLogger bundle at all.
function shape(j) {
  if (!j || typeof j !== "object" || j.app !== "RaceLogger" || !Array.isArray(j.attempts)) return null;
  const num = (v, d) => (isNum(v) ? v : d);
  const gate = (g) => (g && typeof g === "object" && Math.abs(num(g.la, NaN)) <= 90 && Math.abs(num(g.lo, NaN)) <= 180)
    ? { id: clean(g.id, 24), role: ["startfinish", "start", "finish", "split"].includes(g.role) ? g.role : "split",
        la: g.la, lo: g.lo, name: clean(g.name, 16), code: clean(g.code, 4),
        heading: num(g.heading, 90), width: Math.max(4, Math.min(60, num(g.width, 16))),
        ...(g.dir != null && isNum(g.dir) ? { dir: g.dir } : {}) }
    : null;
  const sample = (p) => (p && typeof p === "object")
    ? { t: num(p.t, 0), la: num(p.la, undefined), lo: num(p.lo, undefined), v: num(p.v, 0),
        ay: num(p.ay, 0), ax: num(p.ax, undefined), ...(p.c != null ? { c: num(p.c, 0) } : {}) }
    : null;
  // total samples across every array: a 6 MB body of "{}," would otherwise become ~2.3 M
  // reshaped samples (~40 MB stored); the reshaped bundle is size-capped again in POST
  let budget = MAX_SAMPLES;
  const take = (arr, max) => { const a = (Array.isArray(arr) ? arr : []).slice(0, Math.min(max, Math.max(0, budget))); budget -= a.length; return a; };
  return {
    app: "RaceLogger", version: 1, kind: j.kind === "track" ? "track" : "session",
    track: clean(j.track || "Shared", 40), mode: j.mode === "stage" ? "stage" : "loop",
    driver: j.driver != null ? clean(j.driver, 24) : undefined,
    startedAt: num(j.startedAt, Date.now()), endedAt: j.endedAt != null ? num(j.endedAt, null) : null,
    gates: (Array.isArray(j.gates) ? j.gates : []).map(gate).filter(Boolean).slice(0, 40),
    outline: Array.isArray(j.outline)
      ? j.outline.filter(p => Array.isArray(p) && Math.abs(num(p[0], NaN)) <= 90 && Math.abs(num(p[1], NaN)) <= 180).map(p => [p[0], p[1]]).slice(0, 20000)
      : undefined,
    attempts: j.attempts.slice(0, 500).map((a, i) => ({
      n: num(a && a.n, i + 1), time: num(a && a.time, 0),
      splits: (a && a.splits && typeof a.splits === "object")
        ? Object.fromEntries(Object.entries(a.splits).slice(0, 40).map(([k, v]) => [clean(k, 24), num(v, 0)])) : {},
      samples: take(a && a.samples, 4000).map(sample).filter(Boolean),
      ts: num(a && a.ts, 0),
    })).filter(a => a.time > 0),
    trail10hz: take(j.trail10hz, 40000).map(sample).filter(Boolean),
    hires: take(j.hires, 240000).map(sample).filter(Boolean),
  };
}

export async function handle(req, context, getStore) {
  const store = getStore("sessions");
  const url = new URL(req.url);
  const parts = url.pathname.split("/").filter(Boolean); // ["api","session",id?]
  const rawId = parts[2] || "";
  const id = ID_RE.test(rawId) ? rawId : "";

  if (req.method === "POST") {
    if (parts.length > 2) return new Response("not found", { status: 404 });
    if (!jsonType(req)) return new Response("send JSON", { status: 415 });
    const len = +(req.headers.get("content-length") || 0);
    if (len > MAX_BODY) return new Response("session too large", { status: 413 });
    const body = await readCapped(req, MAX_BODY);
    if (body == null) return new Response("session too large", { status: 413 });
    let j; try { j = JSON.parse(body); } catch { j = null; }
    const token = j && typeof j.token === "string" && /^[0-9a-f]{16,64}$/.test(j.token) ? j.token : null;
    if (!(await rateOk(req, context, getStore, token))) return new Response("too many uploads — try later", { status: 429 });
    const bundle = shape(j);
    if (!bundle) return new Response("not a RaceLogger session", { status: 400 });
    const out = JSON.stringify(bundle);
    if (out.length > MAX_BODY) return new Response("session too large", { status: 413 });
    const newId = rid(16);
    await store.set(newId, out, { metadata: { token: token ? await hashTok(token) : "", at: Date.now() } });
    return Response.json({ id: newId });
  }

  if (req.method === "GET") {
    if (!id) return new Response("missing id", { status: 400 });
    const data = await store.get(id);
    if (data == null) return new Response("not found", { status: 404 });
    return new Response(data, {
      headers: { "content-type": "application/json", "cache-control": "private, max-age=300" },
    });
  }

  if (req.method === "DELETE") {
    if (!id) return new Response("missing id", { status: 400 });
    if (!jsonType(req)) return new Response("send JSON", { status: 415 });
    const raw = await readCapped(req, 4096);
    let b = null; try { b = JSON.parse(raw || "null"); } catch { b = null; }
    const token = b && typeof b.token === "string" ? b.token : "";
    const meta = await store.getMetadata(id).catch(() => null);
    if (!meta) return new Response("not found", { status: 404 });
    const owner = (meta.metadata && meta.metadata.token) || "";
    const mine = !!owner && !!token && /^[0-9a-f]{16,64}$/.test(token)
      && (same(owner, await hashTok(token)) || (!/^h1:/.test(owner) && same(owner, token)));   // legacy: raw token
    if (!mine) return new Response("not yours", { status: 403 });
    await store.delete(id);
    return Response.json({ ok: true });
  }

  return new Response("method not allowed", { status: 405 });
}

// strong consistency: the default (eventual, up to ~60 s stale) lets a burst of uploads all
// read the same old rate-limit count, and a just-made link 404 for a while. A crash answers a
// plain 500 — never a stack trace.
export default async (req, context) => {
  try {
    const { getStore } = await import("@netlify/blobs");
    return await handle(req, context, (name) => getStore({ name, consistency: "strong" }));
  } catch (e) {
    console.error("session:", e);
    return new Response("server error", { status: 500 });
  }
};

export const config = { path: ["/api/session", "/api/session/*"] };
