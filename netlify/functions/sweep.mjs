// RaceLogger — © 2026 Josh "Yoshi" Retief. All rights reserved. See LICENSE.
// Daily housekeeping (Netlify scheduled function — no HTTP route). Without it storage only
// ever grows:
//  - groups: a group is deleted "on sight" 14 days after its last activity (group.mjs
//    getGroup), but a group nobody opens again was never seen — its meta (up to 8 courses)
//    members and boards stayed forever. Here every expired group is purged.
//  - ratelimit: one small record per client address per limiter, forever. Records whose
//    hour window has passed are deleted.
// Bounded work per run (MAX_*): anything left over is picked up the next day.
import { EXPIRE_MS } from "./group.mjs";

const RATE_WIN = 60 * 60 * 1000;
export const SWEEP = { groups: 3000, ratelimit: 20000 };

export async function sweep(getStore, now) {
  now = now || Date.now();
  const out = { groups: 0, expired: 0, blobs: 0, rl: 0, rlDeleted: 0 };
  const gs = getStore("groups");
  const { blobs } = await gs.list();
  // top-level keys are the group metas (6-char codes); everything else is CODE/...
  const codes = [...new Set(blobs.map((b) => b.key.split("/")[0]))].filter((c) => /^[A-Z0-9]{6}$/.test(c)).slice(0, SWEEP.groups);
  for (const code of codes) {
    out.groups++;
    const meta = await gs.get(code, { type: "json" }).catch(() => null);
    const a = await gs.get(code + "/a", { type: "json" }).catch(() => null);
    const last = (a && a.t) || (meta && meta.created) || 0;
    if (meta && now - last <= EXPIRE_MS) continue;
    // expired (or orphaned children of a deleted meta)
    const mine = blobs.filter((b) => b.key === code || b.key.startsWith(code + "/"));
    for (const b of mine) { await gs.delete(b.key).catch(() => {}); out.blobs++; }
    out.expired++;
  }
  const rl = getStore("ratelimit");
  const r = await rl.list();
  for (const b of r.blobs.slice(0, SWEEP.ratelimit)) {
    out.rl++;
    const rec = await rl.get(b.key, { type: "json" }).catch(() => null);
    if (!rec || typeof rec.t0 !== "number" || now - rec.t0 > RATE_WIN) { await rl.delete(b.key).catch(() => {}); out.rlDeleted++; }
  }
  return out;
}

export default async () => {
  try {
    const { getStore } = await import("@netlify/blobs");
    const r = await sweep((name) => getStore({ name, consistency: "strong" }));
    console.log("sweep:", JSON.stringify(r));
  } catch (e) { console.error("sweep:", e); }
  return new Response("ok");
};

export const config = { schedule: "@daily" };
