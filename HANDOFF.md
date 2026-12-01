# RaceLogger — Engineering Handoff

*A DIY GPS + IMU race-telemetry rig (lap timing, data logging, on-phone analysis)
for autocross / rallycross / track days. Written to get a capable new collaborator
productive fast: what it is, where it's going, how it's built, and the landmines.*

---

## 1. TL;DR

- **What:** A small Arduino logger (Seeed **XIAO nRF52840 Sense** + u-blox GPS) records
  GPS + g-force to onboard flash and streams live data over **Bluetooth LE** to a
  **phone web app** (a single static HTML file). The phone is the entire user interface:
  set up the track, time laps live, review runs, analyse data.
- **Where it's going:** From "a lap timer that works" toward "a genuine coaching tool" —
  map-first session review, lap-vs-lap comparison, braking/acceleration-point detection,
  an **optimal (theoretical-best) lap**, delta-vs-optimal, and plain-English pointers on
  where to find time. Rivalling RaceChrono/Dragy/VBOX, but DIY and phone-first.
- **State (2026-07-13):** Very heavily iterated across two intensive days. The learning
  loop exists (venue memory → named corners → carried focus → debrief → leaderboards →
  compare-with-scrubber), a real backend exists (Netlify Functions + Blobs: share links
  `/api/session`, leaderboards `/api/lb`), and the data pipeline is trustworthy with
  honest labelling (vintage badges, rate labels, rebuilt-clock banners). **The bottleneck
  is now validation, not features** — most of the last two days is field-unproven; run
  `FIELD_TEST.md` at the next outing before building anything else.
- **Primary files:** `dashboard/index.html` (the whole app, ~5,300 lines, vanilla JS +
  Leaflet — outgrowing single-file; see Strategy in §8), `firmware-xiao/RaceLoggerXiao/*`
  (logger firmware), `dashboard/netlify/functions/*.mjs` (backend), `FIELD_TEST.md`,
  `LICENSE` (proprietary — © Josh "Yoshi" Retief).

---

## 2. Vision & product principles

These have been earned through the build; honour them.

1. **Driver-first, not data-scientist-first.** The person using this is strapped into an
   E36 pulling to a start line with gloves on. Controls must be huge, obvious, and
   forgiving. Every time the UI exposed hardware/implementation mechanics, it got
   simplified. Example: recording is now *always on* (dashcam model); the driver only ever
   taps one big **START SESSION** button.
2. **The phone is the interface.** The logger should "just record." Anything the driver
   needs to do, they do on the phone. Avoid forcing them to manage device state.
3. **Reliability over features.** The user tests in the wild and reports real failures
   (GPS glitches, missed gates, screen-off catch-up, storage limits). Robustness work is
   valued as much as new features. Filter bad data, degrade gracefully, never lose a
   session, never white-screen.
4. **The `.BIN` on the logger is ground truth.** BLE can drop; flash doesn't. Live/phone
   data is convenience; the full-rate log is authoritative.
5. **Make the useful thing the default; hide the rest.** The user explicitly dislikes
   "hunting" for functions and dislikes "useless graphs." Lead with what matters (the map,
   the times), tuck depth behind clear affordances.
6. **Verify before shipping.** Every change has been syntax-checked and, where there's real
   logic (crossing detection, interpolation, outlier rejection, eviction), unit-tested with
   a small Node harness. Keep doing this — the review environment can't run the app live.

---

## 3. The user (Yoshi) — how to work with him

- Races an **E36** at **autocross and rallycross**. Real driver, hands-on builder.
- Hardware: **u-blox M9 (25 Hz)** GPS taped to the **car roof** (good sky view) with the
  XIAO directly beneath it. Antenna placement is *good* — don't blame placement.
- **Comfortable reflashing firmware** ("firmware changes are 5 seconds") — so firmware
  changes are on the table, but tell him clearly when a reflash is required.
- Deploys via **GitHub → Netlify auto-deploy** (private repo `corgon67/racetelemetry`,
  paid Personal plan): he replaces `index.html` on github.com, Netlify builds in ~30 s.
  If something "isn't there," he may not have uploaded the latest file. **End every
  update with a one-line deploy instruction** ("Deploy: upload `index.html`" / "+ reflash
  firmware" / "nothing to deploy") — he asked for this explicitly.
- **Communication style: concise and direct.** He wants outcomes, not essays. Own mistakes
  plainly (I mis-diagnosed a "1 Hz GPS" problem once — it was actually 25 Hz; the real issue
  was the 10 Hz *BLE transport*, see §7). He values honesty about what's inherent vs fixable.
- He gives excellent field feedback and often diagnoses root causes himself (e.g. realised
  "long laps" were the paddock loop crossing the start/finish line). Listen closely.

---

## 4. System architecture

### 4.1 Hardware
- **XIAO nRF52840 Sense**: nRF52840 (BLE), onboard **LSM6DS3 6-axis IMU** (the "Sense" part),
  2 MB QSPI flash exposed as a USB drive. No spare user button (only RESET). No video out.
- **u-blox GPS** (M8Q/M9N/M10 supported; user has **M9N @ 25 Hz**), UART to XIAO pins 6/7.
- Powered from car; screen-wake handled on the phone side.

### 4.2 Data flow
```
GPS (25 Hz) + IMU (50 Hz)
      │
      ▼
XIAO firmware ── writes ──► LOGxxxx.BIN on QSPI flash   (RTL1 format, full rate, GROUND TRUTH)
      │
      ├── BLE JSON status @ 10 Hz  ──►  phone: live dashboard, map, lap display
      ├── BLE "#T" binary telem @ ~10 Hz batches ──► phone: full-rate (25 Hz GPS / 50 Hz IMU) for hi-res replay
      └── BLE "#FILE" transfer (on request) ──► phone: pull a whole .BIN for analysis
```
The phone app parses all three, stores sessions in `localStorage`, and does all
analysis/replay client-side (same maths as the Python `analysis/racetel.py`).

### 4.3 The three concepts (internalise this — the UX is built on it)
- **Recording** — logger writing the `.BIN`. **Always on** once connected. Not a user action.
- **Timing / "session"** — the driver taps **START SESSION**; this arms lap detection and
  bundles the resulting laps/runs into one reviewable outing. One session = one outing/day.
- **Track** — the saved layout: start/finish line, splits, mode (loop/stage), walked outline.
  Persists across sessions.

### 4.4 Loop vs Stage
- **Loop** (rallycross/track day): one **start/finish** line crossed repeatedly. Laps timed
  **on the device** (`laps.h`). Has a configurable **cooldown** (see §5) to make a loop behave
  stage-like so paddock returns aren't timed.
- **Stage** (autocross): separate **start** and **finish** lines; each run timed
  **client-side** on the phone (`checkStage()`), because the device timer only understands one
  reusable gate. **Two independent lap-timing code paths that must stay conceptually in sync.**

### 4.5 BLE protocol (Nordic UART Service)
- Phone→logger commands (newline-terminated text): `start`, `stop`, `gate <lat>,<lon>`,
  `hires 0|1`, `cooldown <s>`, `level`, `ls`, `get <name>`, `erase`.
  Firmware v2 (Oct 2026) adds: `line <lat>,<lon>,<dir>,<width>[,1]` (directed start / start-finish
  line; trailing `,1` = direction not learned yet, count both ways), `fin <lat>,<lon>,<dir>,<width>[,1]` (finish line = point-to-point timed ON the logger;
  `fin 0` = back to loop), `sum <fromMs>` (summary catch-up: GPS rows only, ~5 Hz, ends
  `#BF done sum`). `gate 0,0` now CLEARS timing (v1 armed a 15 m gate at the parked car!).
  Status JSON adds `"fw":2` and `"md":0|1` (loop / point-to-point). The phone uses `line`/`fin`/
  `sum` only when it sees `fw>=2`, so either firmware works with the current app.
- Logger→phone lines:
  - `{...}` JSON **status** @ 10 Hz (fix, sats, speed, lat/lon, heading, lateral g `ay`,
    horizontal accuracy `ha`, lap state `a`/`c`/`b`/`n`/`l`, recording `r`, filename `fn`, …).
  - `#T <hex>` — batched **binary telemetry** (raw `.BIN` records, hex-encoded) for full-rate
    live streaming. Gated by `hires 1`.
  - `#FILE name size` then raw bytes then `#END` — file transfer.
  - `#LEVELED`, `#ERR ...` — acks/errors.

Status (fw 2, Oct 27 b) also carries `lx` (forward g, levelled board axes) and `fk` (free flash, KB).

### 4.6 Record / file formats (`binlog.h` ↔ phone parser must stay byte-identical)
- File: 8-byte `RTL1` header, then a stream of records:
  - **G record** (41 B, type `'G'`=71): ms, iTOW, lat_e7, lon_e7, alt, speed_cms, heading,
    fixType, numSV, hAcc, ax/ay/az (milli-g), gx/gy/gz (centi-dps). @ GPS rate (25 Hz).
  - **I record** (17 B, type `'I'`=73): ms, ax/ay/az, gx/gy/gz. @ 50 Hz (IMU between fixes).
- The phone reuses the **exact same byte offsets** to parse both the `.BIN` and the live
  `#T` stream. If you touch `binlog.h`, update `analysis/bin2csv.py` **and** the phone parser.

### 4.7 Key files
| Path | Role |
|---|---|
| `dashboard/index.html` | **The app.** Single file: HTML + CSS + vanilla JS + Leaflet (CDN). Everything. |
| `dashboard/netlify/functions/session.mjs` | Share-link backend: POST/GET session bundles (Netlify Blobs). |
| `dashboard/netlify/functions/leaderboard.mjs` | Venue leaderboards: entry-per-blob, best-per-driver top 20. |
| `dashboard/package.json` | `@netlify/blobs` dep — functions need a git/CLI deploy, not drag-drop. |
| `dashboard/LICENSE` | Proprietary licence (also referenced in the HTML header comment). |
| `FIELD_TEST.md` | Structured validation checklist — run at the next outing (see §8 Strategy). |
| `firmware-xiao/RaceLoggerXiao/RaceLoggerXiao.ino` | Main firmware: BLE, logging, telemetry stream, commands, IMU leveling. |
| `firmware-xiao/RaceLoggerXiao/laps.h` | On-device loop lap timer (gate crossing, cooldown). |
| `firmware-xiao/RaceLoggerXiao/gps_ubx.h` | u-blox UBX driver + config (rate, constellations, dyn model). |
| `firmware-xiao/RaceLoggerXiao/binlog.h` | Binary record structs (the wire/file format). |
| `analysis/*.py` | Desktop analysis (`racetel.py` is the reference algorithm), `.BIN`→CSV, GoPro overlay. Source of truth for the schema. |
| `firmware/src/*` | **ESP32 alternative build — NOT maintained, far behind. The user doesn't use it.** |
| `docs/log_format.md` | Log schema doc. |
| `docs/ui-design-handoff.html` | **STALE** — documents an older UI (old LAPS tab, separate Recording button). Don't trust it. |
| `CLAUDE.md` | Project instructions. |

---

## 5. What's been built (feature inventory)

A lot. Grouped by system. All in `index.html` unless noted.

**Recording / session model**
- Always-on recording (auto-`start` on connect); recording button removed; only a small
  secondary stop (needed to free the link for downloads).
- Single **START SESSION** button = arm timing + bundle a session. Loop arms the device gate;
  stage auto-detects each run. Live banner: OFF → ARMED → TIMING.
- Full session trail saved on the phone (10 Hz) so any session is replayable/analysable
  without USB, even with zero completed laps.

**Tabs:** `LIVE · MAP · ACCEL · HISTORY` *(ANALYZE tab killed — July 2026 rebuild)*
- **HISTORY** — chronological **card feed** of sessions; **one tap opens the map-first
  session view** (see below). Raw-`.BIN` tools (logger file list over BLE + open-from-phone)
  live at the bottom of this tab.
- **SESSION VIEW** (the §9 rebuild, done 2026-07-12) — single full-screen page per session:
  hero **Leaflet satellite map** of the whole outing at the best rate stored (hi-res if
  captured, else 10 Hz trail; honest `~X Hz` label), scrubbable, colour modes
  phase/g/delta, brake-throttle onset dots, corner-g labels. Below: runs table (tap MAP to
  scope the map to one lap, FULL RUN to zoom back out), lap & sector table, sector verdicts
  + theoretical best, lap compare, speed/delta-vs-distance, g-g, accel bests, share/CSV/
  delete. The same view renders raw `.BIN` files (map included). `renderSvRuns`/
  `openSessionView`/`setupReplay` are the entry points.
- **ACCEL** — configurable speed brackets (0–60, 40–120, any) with live timing + best-per-
  session; post-run bests computed from the trace. Dedicated tab (was on Live, moved off).
- **MAP** — Leaflet satellite (Esri) map; place/edit start-finish/splits (gate lines have
  heading + width); walk-capture a track **outline** (visual reference only, not gates);
  compact gate editor (rotate + width together, move behind a toggle, trash, Back).

**Gate / split logic**
- Splits auto-numbered by **driving order** (nearest point along outline/best-lap/trail) and
  fire **sequentially** (crossing an early part of track can't trigger a later split).
- Analysis crossing detection (`gateCrossTimes`) uses the **actual placed gate line** (same
  geometry as the live timer) and works at low speed — replaced an older path-reconstruction
  method that missed slow/odd crossings.

**Replay & analysis**
- Full-screen **replay**: scrubbable, satellite map, colour modes (phase / g / delta),
  brake-throttle onset dots, corner-g labels. Uses **50 Hz** hi-res if the session has it,
  else 10 Hz trail. Per-lap "VIEW" is still 10 Hz (alignment TODO).
- **Analysis overlay**: lap/sector table, sector verdicts + theoretical best, lap compare
  (map coloured by who's faster + delta trace), speed-vs-distance, delta-vs-distance, g-g,
  acceleration bests. **Theme-aware colours** (was hard-coded for dark; broke on light).
  **Whole-run fallback** when no laps detected. Single-lap sessions hide compare/delta panels.
- **Out-lap flagging**: laps > 1.5× median greyed as "OUT", excluded from best & charts
  (fixes the paddock-lap pollution).

**Reliability**
- **GPS outlier rejection** (`acceptFix`): rejects "teleport" jumps beyond what speed allows,
  and (with firmware `ha`) low-accuracy fixes — protects trail, crossings, map. Self-recovers;
  large time gaps (screen was off) allow bigger jumps.
- Device-side: `laps.update` skipped for fixes with `hAcc > 25 m`.
- **Screen-wake**: re-baseline + snap map on visibility resume (no fast-forward catch-up).
- **localStorage quota resilience**: hi-res stored in its own per-session keys; every write
  quota-guarded; on overflow sheds oldest hi-res → old trails → old sessions, never the active
  one; user notified. Corrupt-DB load falls back to defaults.
- **Auto-connect** to a previously-paired logger on load (needs Chrome `getDevices`; there's a
  Settings toggle + on-screen diagnostics for why it might not connect).

**Firmware features** (all **need a reflash** to be active)
- 50 Hz binary telemetry stream (`hires`), `hAcc` in status, low-accuracy fix rejection,
  loop **cooldown** (`cooldown` cmd + `laps.h` disarm-after-lap), **on-demand re-level**
  (`level` cmd; `calibrateLevel` now resets `Rcal` to identity first so re-leveling is
  absolute), automotive dynamic model + baud/rate config.

**Sensor / calibration**
- Boot-time IMU leveling maps gravity to +Z so lateral/longitudinal g read ~0 at rest —
  **but it's a one-shot snapshot tied to the mounted orientation.** Handle-and-replace changes
  the reading (this confused the user until explained). The `level` command / a future tap-tare
  fixes it on demand. Leveling only corrects tilt (pitch/roll), **not yaw** — the board's X must
  point fore-aft or lateral/longitudinal g get mixed.

**Sharing**
- **SHARE / EXPORT**: bundles a session (metadata + gates + 10 Hz trail + 50 Hz trace) as one
  JSON to the phone's native share sheet (or downloads).
- **OPEN A SHARED SESSION**: imports that JSON as its own session in History (SHARED badge,
  recreates the sender's track so it's fully analysable). No server — file-based sharing.

---

## 6. Current state (2026-07-13)

- **Deployed:** GitHub → Netlify auto-deploy (see §3). Backend live: `session` +
  `leaderboard` functions on Netlify Blobs.
- **Firmware:** current flash includes 25/50 Hz `#T` streaming, backfill (`bf`), device-ms
  timestamps, `gr`/`ci` diagnostics, UART-overrun fixes (pumpGps + 57600 baud), GPS config
  self-heal, fast-conn-interval request, auto-stop-on-fetch. Bench-verified to
  `link 10/s · gps 17–25/s`; **not yet proven over a full event.**
- **Old data:** pre-fix sessions carry burst-corrupted clocks; the app rebuilds their time
  axis (distance ÷ speed) and badges them **≈ CLOCK** (recomputed times ±1–2%). The runs
  table (line-timed) is always exact. Session vintage badges: 25 Hz / 10 Hz / ≈ CLOCK.
- **Validation is the bottleneck:** run `FIELD_TEST.md` top-to-bottom at the next outing.
  Riskiest unproven surfaces: camera reparenting, GoPro BLE, gate drag handles, backfill
  under real packet loss, leaderboard concurrency.
- **ESP32 build is abandoned/behind.** Ignore unless asked.

---

## 7. Non-obvious constraints & gotchas — READ THIS

1. **The `.BIN` is 25 Hz, but the *live BLE status* is only 10 Hz.** This is the root cause of
   "sparse replay." The GPS/logger are fine; the throttle is the transport. The 10 Hz JSON
   status was kept light historically (verbose JSON + Web Bluetooth notification-rate limits +
   battery). The newer `#T` binary stream *does* carry full 25 Hz GPS / 50 Hz IMU at only
   ~1–4 KB/s — well within BLE's ~15–25 KB/s. **So "keep it light" no longer really applies to
   the binary channel; there's headroom to push more.** (Open question the user raised — see §8.)
2. **Three clocks.** Device `millis`, GPS time-of-week (`iTOW`), and phone wall-clock
   (`Date.now`) all appear. Live timing uses `millis`; hi-res samples use device `ms`; the
   10 Hz trail uses wall-clock. **Aligning a single lap to the hi-res stream is unsolved** —
   that's why per-lap replay is still 10 Hz. GPS time is the right basis for precise timing and
   isn't fully used yet.
3. **Two lap-timing implementations** (device `laps.h` for loop, phone `checkStage` for stage).
   Keep them conceptually consistent; the offline analyser (`gateCrossTimes`) is a third path
   deliberately matched to the placed-line geometry.
4. **IMU leveling is a one-shot, tilt-only (no yaw), boot-time snapshot.** See §5 Sensor.
5. **Web Bluetooth reality:** HTTPS required; first connect needs a user gesture; silent
   reconnect (`getDevices`) is behind a Chrome flag on some Androids. Chrome can suspend JS /
   drop BLE when the screen locks (hence the wake lock + resume handling).
6. **u-blox config isn't ACK-checked.** Commands are fired and assumed to land. A rate the
   module rejects silently stays at default. (M9N does 25 Hz here; an M8Q would need 10 Hz.)
   Adding ACK+retry is a known reliability gap.
7. **Review-environment quirk (for an AI working the same way I did):** the Linux sandbox mount
   served a *size-capped snapshot* of large files, so `grep`/`node --check` couldn't see the
   tail of `index.html` (the dashboard). I verified by (a) `node --check` on the readable prefix, (b) the
   authoritative file-Read tool for the tail, and (c) Node unit tests of extracted pure logic.
   If you hit "function not found" in grep on a big file, it's probably beyond the cap — trust
   the Read tool.
8. **Two stores (since 2026-11-25).** localStorage (~5 MB) holds sessions/tracks/venues/settings
   and the 10 Hz trails; IndexedDB "racelogger" (v2: `bin` raw .BIN copies, `hires` full-rate copy
   per session, `hilive` 5 s batches of the live day) holds the big data. `hiStore` (02) is the only
   way in; `loadHires` stays synchronous via a 24 MB in-memory cache, so async entry points must
   `await ensureHiRes(s)` first (openSessionView does). Full-rate copies are shed only near the real
   quota (`navigator.storage.estimate`, 90%); a shed copy flips the pip to PART. No IndexedDB →
   falls back to the old `rl_hires_*` keys. Trails too (v3 `trails` store, `trailStore`): closed
   sessions' `s.track` lives in IndexedDB and the blob keeps `trailN`/`trailBytes`/`trailAx`;
   `hiReady`/`ensureHiRes` cover both; the live day stays in sessTrack + rl_ckpt; trails are shed
   only after every full-rate copy.
   Lap samples too (v4 `samples` store, keys `<sessionId>|<token>`; on each attempt `a.sk`, `a.smpIdb`,
   `a.smpN`); `ensureHiRes` also loads them and `smpReady` gates the session view. The blob is now
   per-day metadata only (~3.4 KB/day; 30 days ≈ 141 KB). Full-rate copies keep up to `HI_KEEP_MAX`
   = 120k samples (a 40-min 25 Hz day in full). History renders lazily on first open.

---

## 8. Open work / roadmap (roughly prioritized)

### Strategic direction (agreed with the user, 2026-07-13)

**Priority order — do not reshuffle without him:**
1. **FIELD-TEST FREEZE.** No new features until `FIELD_TEST.md` has been run at a real
   outing. The built-vs-proven gap is the project's biggest risk.
2. **Build step / modularisation.** The single 5,300-line HTML has outgrown itself (even
   verification requires assembling the file in fragments). Split source into modules in
   the private repo; `esbuild` bundles + **minifies** to the deployed `index.html`. This
   is also the agreed answer to his code-protection concern at the client tier: readable
   source lives only in the private repo; the site serves minified output. (Agreed
   explicitly: an APK does NOT protect code — decompilable; don't sell it to him as such.)
3. **Unify the two lap tables.** Live-timed + recomputed laps confuse even the author.
   One list: line-timing provides the number, recomputation provides sectors/zones,
   paired by time window, orphans flagged. Design task, not caption task.
4. **Coach depth: corner-level cross-session intelligence** (all-time corner bests per
   venue — data already in `db.venues[].corners` + sessions, unwired). Build this layer
   **server-side from day one**: real IP protection = code that never ships. Split rule:
   offline-critical (live timing, basic zones) stays client; deep/chargeable intelligence
   goes in functions.
5. **In-app self-test**: canned old-format + new-format sessions pushed through
   import→open→analyze from a hidden menu entry, so runtime regressions (the const-crash
   class) surface on the phone in seconds instead of at the track.
6. **APK/Capacitor** only when triggered by: iOS users (Safari has no Web Bluetooth —
   needs native BLE), Play-Store distribution, or native camera needs. It is a
   distribution decision, not protection and not soon.
7. **Cloud accounts/profiles** (identity beyond `driverName`, sessions following the
   user) — natural once the share/leaderboard workflow proves itself at a real event.

### History of completed rounds

**DONE 2026-10-26 — "Just Record", screen-off recovery, three screens, firmware v2**
(review + plan: Claude doc "RaceLogger — Usability Review (Oct 2026)"; backup of the
previous files in `_backup_2026-10-26/`). Deploy: upload `index.html` (+ reflash for v2).
- **Day model / Just Record** (`dayWatch`, `startSession({auto})`, `seedFromPreRoll`): connected
  and moving >8 m/s for 3 s starts a day by itself (no track needed); the 2.5 min before it
  (`preRoll`, `hiPre`) is seeded in so the launch is included. MENU → FIND RUNS BY ITSELF.
- **Run finder** (`findRuns` → `analyseMove` → `evalRun`): stops ≥8 s split the day into moves;
  a run = standing start (rest → 12 m/s within 4 s) that corners (≥0.35 g when g data exists)
  inside 1.5 km. Loop if it re-crosses its own launch line (else a line late in the run);
  otherwise point-to-point (finish = last speed peak before slowing). Lines sit between samples
  (start +2.7 m, finish −1.3 m). Runs: `s.runs[]` {key, launchMs, endMs, kind, laps, time,
  status new|nofit|fits|confirmed|rejected, pts(only while pending)}.
- **Between-runs card** (`renderRunCard`, `runCardSlide`, `flipRunKind`, `confirmRun`, `rejectRun`):
  SVG of the run + inferred lines, sliders, RIGHT / IT WAS A LOOP|POINT-TO-POINT / NOT A RUN.
  Confirm = the track (lines + outline = the run) and `reconcileFromRecording` re-times the day.
  `scanRuns` also recognises a saved track nearby the runs fit and switches to it.
- **The logger is the single source of truth** (the TRUTH setting is gone). Every attempt has
  `src`: `"rec"` = re-timed from the logger's full-rate recording (final), `"dev"` = the logger's
  own lap timer (final until the recording covers it), `"live"` = re-measured on arrival
  (shown "provisional", replaced). `reconcileFromRecording` runs on `truthSamples()` (25 Hz `#T`
  rows, holes filled from the 10 Hz status stream — same logger, same clock), OVERWRITES the time
  of any entry within 3 s of a recorded lap end when the stream is full-rate (≥8 pts/s, no hole
  >1 s), replaces gap laps (`prov`, `gapFrom/gapTo`) and adds laps the phone never saw.
  `sessionBest`/`sessionLapCount`/debrief/PB all read that one list (stored to 3 decimals).
  Old logs (phone-timed attempts + recording): `unifyLapsTable` writes the recording's times back;
  `pairLaps` now pairs IN DRIVING ORDER (DP) — nearest-time pairing swapped laps of similar
  length. The session view shows one figure per lap, no "(live x)". Exports carry `source`.
- **Screen-off** (`deviceLapAccounting`, `noteArrival`, `onLapComplete(times,fresh,count)`): every
  lap the logger finished is recorded (was: only the newest); stale = no voice/vibe and a
  "While you were away" strip; laps with a stop are re-measured from the launch (v1 15 m circle
  fires while creeping onto the grid) or dropped as pit trips; `syncGate` never resends an
  identical line (v1 reset its counter on every reconnect) and `healGate` re-arms a logger that
  lost its line; crossings are never tested across a >1.5 s gap; a stage run with a gap or a
  10 s stop is cancelled (the recording recovers it).
- **UI**: header connection pill (`updateLinkPill`, `openLinkSheet`) replaces dots + RECONNECT;
  CONNECT/DEMO only before the first pairing (`firstRunUI`); keep-alive asked once
  (`askKeepAlive`); paddock order (state strip + END on top, run card, Today list); driving screen
  opens >30 km/h and closes after 6 s still (`autoDashTick`); MENU = basics + ADVANCED; LIVE tab is
  TODAY; ACCEL tab moved to MENU → ADVANCED; gate editor has "slide along your driven line".
- **Lap truth**: `detectLaps` drops laps spanning a >2.5 s data hole and flags laps with ≥8 s
  stopped as `pit` (out). Start-line crossings count from 0.8 m/s when the car launches
  (`launchingAt`).
- **Demo days** (`startDemoDay('rallycross'|'autocross', {fw:2})`): pit → staging → launch → laps
  → overlap → exit, with an emulated logger (v1 circle or v2 lines), `#T` stream, `bf`/`sum`
  backfill and `demo.sleep(secs)` to simulate the screen going off. DEMO button = rallycross day.
- **Firmware v2** (`laps.h` rewrite, `.ino`): directed line crossing with interpolated time,
  finish line, a lap/run stopped 20 s is cancelled, same-line resends keep the count,
  `startLog()` no longer resets laps, monotonic LOG numbers, parked = 1 GPS row/s and no IMU rows
  (a day fits the 2 MB flash), summary catch-up. Watchdog deliberately NOT added (risk of resets
  in the bootloader during uploads) — revisit with the board on the bench.
- **Connection hygiene** (after an independent review): on a (re)connect the phone waits for the
  logger's FIRST status before re-arming or backfilling (`connSyncPending`) — before that `st` is
  stale or empty and a v2 logger got v1 commands; `syncGate` remembers what it sent this connection
  (`lastLineSig`) and resends after a learned direction or any line edit; v1 is only sent a gate
  when it doesn't already have that point. An auto-started day that finds no run in 30 min (a road
  drive) is dropped (`abandonDay`); venues are created when a run is confirmed, not when a day
  starts. The day's trail is checkpointed every 2 min to its own key `rl_ckpt_<id>` (3k points,
  never evicts other data) and restored after a tab reload.
- **Tests**: `tests/app/` runs the demo days in headless Chromium (see its README).

**DONE 2026-07-12 (this pass):**
- **Map-first session view** (§9 rebuild) — one tap on a History card = map hero + all
  analysis below; separate Replay/Analyze overlays and the ANALYZE tab removed.
- **Back-gesture navigation** — History-API layer stack (`navPush`/`navConsume`/popstate);
  back closes the top overlay (session view / bottom sheet / full-dash) instead of the app.
- **Vintage racing design system** — cream/tarmac palette, Monza/Racing-Green/Gulf-Blue/
  Marigold accents, Anton display + Space Mono data type, 2px carbon borders, hard offset
  shadows, mechanical button presses, grain overlay. Cream (light) is the default for new
  installs; **his phone may still have `theme:"dark"` saved** — MENU → LIGHT or AUTO.
- **System-theme auto-switch** (`theme:"auto"` follows `prefers-color-scheme` live).
- **First field data (ARP, 2026-07-12) fixes:** trail cap 4000→16000 pts (was collapsing a
  43-min outing to ~1.5 Hz → "sparse map" report), hires cap 9000→20000; honest `~X Hz`
  labels; out-lap threshold now median-of-fastest-cluster ×1.5 (plain median failed with
  alternating paddock laps); onStatus now closes a finished lap BEFORE pushing the tick's
  sample (each lap used to end with one stray next-lap sample).

**DONE 2026-07-13 — gap backfill ("never download manually"):**
- Firmware: `bf <fromMs>` command + `pumpBackfill()` — re-streams every record with
  `ms >= fromMs` out of the CURRENT `.BIN` (flushes first, reads via a second File32
  handle) as normal `#T` lines while recording/status/live-telemetry continue; paced
  ~4.8 KB/s raw; `#BF start/done` acks; refuses during a file transfer. Fixed a compile
  error too (`HEX` array collided with Arduino's `#define HEX 16` → `HEXDIG`).
- Phone: tracks `hiResLastMs`; sends `bf lastMs+1` automatically on BLE reconnect and on
  screen-wake during a session (`requestBackfill`); `buildHiRes` dedupes the seam;
  status line shows "recovering missed data / recovered". Unit-tested end-to-end
  (`skip/send pacing, batch bounds, resync, merge gap-free`). **Needs the reflash.**

**DONE 2026-07-13 — time-axis + live-latency fixes (ARP follow-ups):**
- The ARP trail's timestamps were 100% burst-compressed (Android delivered BLE
  notifications in ~1 s clumps; wall-clock stamping made minutes of driving look like
  milliseconds) → analysis produced nonsense lap/sector times. Fixes: status JSON now
  carries `ms` (device millis) and the phone stamps its session trail with it; the
  session view detects a burst-corrupted axis on OLD sessions and disables the
  lap/sector analysis with an explanation instead of printing garbage.
- Live position hopping ~1 Hz: firmware now requests a fast BLE connection interval
  (`Bluefruit.Periph.setConnInterval(9,24)`), and the live car marker is driven
  directly from the newest 25 Hz `#T` fix when hi-res streams. Needs the reflash +
  a real-world check that Android honours the interval request.

**DONE 2026-07-13 (bench debugging with live diagnostics):**
- **UART RX overrun was crippling the GPS** (`gps 0/s` with 14 sats): Serial1's ~64-byte
  RX buffer holds 5.5 ms of 115200-baud data, but BLE write-retry loops stalled loop()
  for tens of ms → most NAV-PVT frames corrupted → ~0–3 decoded solutions/s AND a
  degraded `.BIN` (records only written for decoded fixes). This was almost certainly
  the real cause of the earlier "1.3 fix/s", not config rejection. Fix: `pumpGps()` (poll+log+
  lap-update, recursion-guarded) is called inside every BLE wait loop (flushTel,
  pumpBackfill, pumpFileSend). Diagnostics now live in the status line: `link N/s ·
  gps N/s · ci Nms · ±Nm` (`gr`/`ci` fields in status JSON).
- **"Fetch full-rate always comes back empty"**: every reconnect/resume sends `start`,
  which rotates to a NEW .BIN, so the session's file pointer chased the newest (often
  seconds-old, dir-entry-still-0-bytes) file. Fixes: firmware `startFileSend` now
  auto-stops recording (dir entry finalised, no more phone-side stop-race) and reports
  `#ERR file is empty` honestly; the phone tracks ALL of a session's .BINs
  (`s.logFiles[]`),  (`s.logFiles[]`), fetches them sequentially, skips failed/empty ones, and analyses
  the concatenation.

**DONE 2026-07-13 (round 7 — the phase model, fixed twice):** field reports "mostly
coasting, makes no sense" then "now everything is corner" had three stacked causes:
(1) speed-only classification called constant-speed cornering "coast" → FOUR phases now:
power / brake / corner (|ay|>0.35 g, no longitudinal change) / coast (the rare dead-time
label), with legend chips in the map bar; (2) window-endpoint slopes amplified GPS noise
→ half-window means; (3) **the ±0.35 s window found no neighbours at coarse sample
spacing** (old ~1.5 Hz trails) so the slope silently computed 0 and nothing ever read
power/brake → the window now always includes ≥1 sample per side. Also
`trailAxisBroken()`/`repairTimeAxis()`: burst-corrupted old trails get their clock
REBUILT from distance ÷ speed (positions + device speeds are trustworthy) instead of
analysis being refused — banner marks lap times ~±1–2% approximate; head-to-head uses
the same repair. Validated on the REAL ARP trail: driven line = 39% power / 39% brake /
8% corner / 14% coast (plausible point-and-squirt rallycross); 25 Hz synthetic
regression still passes. NOTE: the user analyses OLD (pre-firmware-fix) files — always
ask which data vintage a complaint refers to before touching algorithms.

**DONE 2026-07-13 (round 8 — analysis UX batch):**
- History: imports live in a collapsed "Shared with me (n)" section with the import
  button inside (`sharedOpen`/`toggleShared`); your own sessions get the space.
- Session view playback: ▶ PLAY / 1×2×4× real-time replay (`rpTick`; scrub = seek;
  binary-search scrub lookup). Charts: labelled axes + tap-to-read values
  (`wireChartReadout`, `speedAtFrac`).
- **Deterministic Coach card** (`computeCoach`/`renderCoach`): consistency verdict, longest
  coast (dead-time) zones, braking profile, top speed, peak-g — each insight tappable
  (`coachJump` drives the hero map to that instant). Deliberately NOT an LLM: offline,
  free, testable; an agentic "ask about this lap" layer can ride the Netlify backend later.
- Live tab: 🎥 CAMERA + GOPRO buttons row (`w_video` widget). GoPro = Open GoPro BLE
  shutter remote (HERO9+, service fea6, cmd b5f90072-…; `gopro*` fns) — no preview, its
  point is TIMING: shutter-from-app stamps `s.videoOffset` so footage auto-syncs.
  UNTESTED on real hardware.
- Long-press any session-view card HEADER (450 ms) to fold it to its strip; persisted in
  `settings.cardFolds` (`toggleFold`/`applyFolds`).

**DONE 2026-07-13 (round 9 — the declutter, after a deserved telling-off):** the user
invoked principle §2.5 ("make the useful thing the default; hide the rest") against the
button sprawl. New rule going forward: NEW CAPABILITY LANDS BEHIND EXISTING SURFACES
(header icons, collapsed groups, long-press, widget corners) — never as new always-visible
chrome. Changes: camera/GoPro row removed from LIVE → header 🎥 icon opens a small sheet
(`openVideoMenu`); the phone camera is now a MODE of the minimap panel (📷 fab swaps
map↔camera preview, ● REC + ⛶ fullscreen in its corner; `camInline`, `camAttach` reparents
the video/canvas between minimap and camView so recording survives every transition);
OBD connect button moved to MENU (guards added — its old button no longer exists in DOM);
History's raw-.BIN tools live in a collapsed "▸ Raw logger files" group (`toggleRaw`);
long-press-to-fold now works on EVERY card app-wide (listener moved to document).
Plus: **gate transform handles** (`showGateHandles`) — in the gate editor, blue centre
handle drags to move; gold endpoint handles rotate+resize about the centre in one gesture
(width=2×dist, heading=bearing); buttons kept for fine adjustment; handles cleared in
`hideSheetNow`. All UNTESTED live (camera reparenting + Leaflet draggable markers are the
risk points).

**DONE 2026-07-13 (round 10 — THE LEARNING LOOP, the actual product):**
`db.venues[trackId]` = per-venue memory: `pb` + `pbHistory`, `corners` (learned from the
PB lap: |ay|>0.35 g held ≥0.6 s, numbered T1..Tn by driving order, stored as distance
fractions f0/f1), and `focus` (ONE carried-forward target). Flow: END SESSION →
`updateVenueMemory` (headless `analysisLapsFor`) → **debrief sheet** (best + PB context /
NEW PB, 🎯 focus verdict improved/worse/even vs baseline, PB trend, OPEN FULL SESSION).
Coach card now: venue PB header, insights annotated with corner names ("T3 — 1.8s
coasting…"), 🎯 SET Tn AS FOCUS button (baseline = time through that corner's fraction
range on this session's best lap); next session at the venue auto-checks it. Old own
sessions get folded into venue memory on first open (`!s.debrief`). Unit-tested: corner
detection (3 synthetic corners, ordered, located), baseline math, focus delta detection.
Imported sessions never touch venue memory. Next steps for the loop: corner-level
all-time bests table per venue, focus suggestions ranked by recoverable time, and the
debrief as the default post-session screen on the phone (currently a sheet).

**DONE 2026-07-13 (round 11 — track walk smarts + venue leaderboards):**
- Track walk: taps within 30 m of the walked outline SNAP onto it (start/finish placeable
  after the fact, exactly on the line); ✨ AUTO-PLACE SPLITS (`autoSplits`, in the tap
  sheet + offered after saving a walk) spaces N splits evenly by distance along the
  outline from the S/F (or between start↔finish in stage mode), perpendicular headings;
  OUTLINE map button toggles the dashed overlay per track (`t.outlineHidden`).
  Geometry unit-tested (square-track splits land on corners; snapping verified).
- Venue leaderboards: `netlify/functions/leaderboard.mjs` (Blobs store "leaderboard",
  entry-per-blob so no write races; POST /api/lb, GET /api/lb/:key returns top-20 best-
  per-driver). Venue key = start-line coords (3 dp) + mode + lap-length bucket (100 m) —
  same physical venue+layout from any phone, layout changes fork the board. Session-view
  card: REFRESH / SUBMIT MY BEST (uploads the session too; entries carry `sid` so VIEW
  opens the actual lap via import). Club-trust, unverified — stated in the UI. Blobs is
  ample at club scale (~150 B/entry, reads capped at 200 entries); a real DB only if this
  goes big.

**DONE 2026-07-13 (round 12 — the charts, rebuilt for humans + buddy comparison):**
The unreadable multi-line spaghetti (speed-vs-distance, delta-vs-distance) and the two
overlapping compare cards (same-session + head-to-head xc) are GONE, replaced by ONE
"Compare laps" module: lap A (this session) vs lap B from ANY source — a middle dropdown
lists every other session incl. imported friends' (laps computed on demand via
`analysisLapsFor`). Three synced views (map coloured by who's faster + cursor dot; speed
overlay, thick green = you; gap trace with green/red fill, "climbing = gaining") + a
SCRUBBER that walks all three with a live readout ("62% · T3 — you 74 vs 69 km/h · gap
+0.42s and gaining" + 📍 jumps the hero map). Charts show shaded corner bands (T1..Tn
from venue memory) instead of naked percentages. g-g kept with a plain-English caption.
Key fns: `cmp` state, `fillCmpSrc/fillCmpB/cmpSrcChange/renderCompare/drawCompare/
cmpScrubMove/cornerBands`. Dead code removed: xcCard, runXCompare, buildXcSelect,
anaspd/anadel charts. "Profiles" = driver name in shares (full accounts = future cloud).

**DONE 2026-07-13 (round 13 — lap sanity + coach selector + validation prep):**
- Recomputed lap detection now requires crossing start/finish AT SPEED
  (`gateCrossTimes(pts,g,minV)`, arm speed for S/F, permissive for splits) — paddock
  transits no longer become laps (fixed the 8-vs-6 live/recomputed mismatch; residual
  time differences are method (±0.1–0.2 s) or ≈CLOCK reconstruction (±1–2%)).
- Coach: "Analysing: Lx" selector (`coachLapN`/`coachPick`) — insights/corners/📍 anchor
  to any chosen lap, default best; focus baseline stays vs best lap.
- **Session vintage badges** (`sessionVintage`/`vintageBadge`, cached `_vint`): 25 Hz
  (green) / 10 Hz (neutral) / ≈ CLOCK (amber, rebuilt timestamps) on History cards and
  the session-view runs header — expectations set before numbers are read.
- **`FIELD_TEST.md`** written (repo root): the long-outstanding structured validation
  checklist — bench diag numbers, session mechanics incl. backfill + paddock-crossing
  check, analysis, gates/track tools, video/GoPro/share, endurance. NEXT TRACK OUTING
  SHOULD RUN IT before any further feature work; most of rounds 4–12 is field-unproven.

**DONE 2026-07-14 (round 14 — corner-store field-report fixes + coke-log forensics):**
User drove to the corner store (Jul 12) and a "coke" stage run (Jul 14, session file
analysed directly). Fixes, each traced to a root cause:
- **Logger records from power-on** (`RaceLoggerXiao.ino` setup ends `if (sdOk)
  startLog();`) — the dashcam model, properly. Root cause of "didn't record my trip
  home" AND "file is empty": recording used to require a phone "start", so a car
  power-cycle with the phone disconnected produced nothing.
- **Auto-reconnect on wake**: `visibilitychange` now re-wires `bleDev`
  (`wireUpDevice` → fallback `watchForDevice`) instead of assuming the link survived.
- **startSession() guard**: confirm dialog when neither logger nor phone GPS is
  attached — no more silently-empty sessions.
- **Junk-point epidemic solved twice** (the "map showed me all over the world" bug).
  Forensics on the coke log: 8,562 hires points, 229 junk — pre-fix GPS records
  (la≈0.085/lo≈16.78 garbage, ay spikes to ±28 g) plus one corrupt ms (0x2FFFFFFF).
  Clean remainder: contiguous 48.7/s, max gap 0.08 s — the pipeline is genuinely
  healthy. (a) Ingestion gate in `onTelemetry`: G records buffered only if fix 3–6,
  |la|≤90, |lo|≤180, |ay|<8 g, ms<0x7F000000; I records sanity-checked likewise.
  (b) Retro filter `dropJunkPoints` (median-locality, >0.5° from session median = junk)
  applied in `openSessionView` + `analysisLapsFor`, so already-saved sessions clean up.
  Verified against the real coke file: 229/229 junk removed, 0 legit points touched.
- **ONE lap table** (`unifyLapsTable`): recomputed sectors are paired to line-timed
  attempts by time proximity (tol 2.5 s, 4 s on ≈CLOCK) and merged as S1..Sn columns
  into the runs table; the separate "analysis" table only appears if pairing fails.
  Footnote explains times=line, sectors=recomputed. Logic unit-tested.
- **BIG MAP** replay-bar toggle (`toggleReplayTall`, 44vh↔76vh + invalidateSize) —
  see more map; cards below still long-press-fold.
Explanations owed to the user (in the reply, keep for support): start point sits a few
feet past the line because live capture begins at the first sample AFTER the crossing
(analysis interpolates the exact crossing — times are right); replay jitter was junk
points + a 10 Hz-trail session, not a rate problem; his "file is empty" chain
(disconnected start → nothing commanded recording) is now impossible.

**DONE 2026-07-17 (round 15 — boot-freeze post-mortem + fleet support, 7 units):**
- Round-14's `startLog()` in setup() BRICKED the user's board on the desk: boot-time FAT
  writes raced the PC's USB-MSC reads of the same QSPI flash → both sides froze (looked
  dead; double-tap-reset bootloader recovers). Auto-record now lives in loop(): starts 3 s
  after boot ONLY if `!TinyUSBDevice.mounted()` (car chargers never enumerate; a PC does),
  stops if a PC mounts mid-session. `autoLogOk` flag: phone "stop" sticks until "start"
  or power-cycle. Plus dashcam ring: `deleteOldestLog()` keeps ≥96 KB free at startLog
  and rotates on write failure — always-on recording can no longer fill the 2 MB and die.
- Fleet (user is building 6 more units): BLE name is now derived per-unit from
  `NRF_FICR->DEVICEID[0]` ("RaceLogger-3F2A") — identical firmware on every board, zero
  per-unit edits (level calibration is per-boot already; nothing else is unit-specific).
  App: `settings.lastLogger` remembered on connect and preferred by autoConnect (won't
  grab a friend's unit at a shared event); connected unit shown as "#3F2A" in the topbar;
  sessions stamp `s.logger`. namePrefix filters already match the suffixed names.
  Untested on hardware: `TinyUSBDevice.mounted()` gating + FICR name (compile in Arduino
  IDE will confirm; both are standard Adafruit nRF52 APIs).

**DONE 2026-07-17 (round 16 — group-day readiness deep dive, before 7-unit mass test):**
- **Reconnect rebuilt as a loop** (the field complaint that wouldn't die): 6 s interval
  while disconnected+visible — retries `bleDev`, or rediscovers via `getDevices()` after
  reload (prefers `settings.lastLogger`); 8 s `Promise.race` timeout + `gatt.disconnect()`
  unjams Android's forever-pending `gatt.connect()`. One-shot attempts and flag-gated
  `watchAdvertisements` were why wake/reload reconnects kept failing.
- **SHARE TRACK links** (`shareTrack`/`importTrackBundle`, SHARE button on Tracks cards,
  `#t=id` hash): the organiser shares ONE link; every phone imports identical
  gates/splits/outline (merge-by-name, auto-selects). Rides /api/session with
  `kind:"track"`, `attempts:[]` to satisfy server validation. Without this, 7 hand-placed
  start lines diverge → sector/lap/leaderboard incoherence.
- **Leaderboard bucket-fork fix**: lap length is measured off each driver's own line, so
  same-venue drivers can straddle a 100 m bucket → `lbFetchMerged` reads len±1 buckets and
  merges best-per-driver (submits stay exact). Unit-tested (merge, case-insensitive dedupe).
- **8 MB share cap guard** (`bundleJsonFit`): hires halved until the bundle fits — long
  sessions no longer fail SHARE LINK or leaderboard submit; times unaffected.
- FULL-FILE `node --check` now possible (mount finally serves all ~5,300 lines) — passed.
- Group-day runbook (told to user, not in a file): all 7 boards on CURRENT firmware
  (unique names; old firmware cross-contaminates), friends: open site → CONNECT → pick
  their unit → MENU DRIVER NAME → open Yoshi's track link. Known-untested: track-link
  import + camera/GoPro at multi-phone scale.

**DONE 2026-07-20 (round 17 — weekend solo field test: "2 of 10 laps"):**
Root-cause chain: screen off → Android suspends Chrome → BLE dies + stage timing (phone-
side!) stops → laps exist only in the logger's .BIN → recomputed laps that didn't match a
phone attempt were HIDDEN by round-14's unifyLapsTable → user sees 2 laps and a useless
10 Hz "MAP". Fixes:
- **unifyLapsTable both-ways**: unmatched recomputed laps join the ONE table as ◦ rows
  (MAP → coachJump; footnote says "N laps the phone missed, recovered from the logger");
  works even with ZERO attempts. Unit-tested with the exact 2+8 scenario.
- **Auto-fetch**: openSessionView pulls the .BIN automatically when connected and hires
  is missing (`s._autoFetched` once per load) — the FETCH button is now the fallback,
  not the flow.
- **Wake-reconnect dead-code bug**: the round-13 wake reconnect was nested inside the
  "still connected" branch = never ran when the link had died. Rewritten; wake-lock also
  re-grabbed mid-session-while-disconnected, and startSession holds the lock + shows a
  dismissable "leave the screen ON" hint. Platform truth: a browser CANNOT keep BLE
  alive with the screen off — mitigation is wake lock + honest messaging + recovery.
- Remaining from this report, NOT yet built: guided venue setup (map/track/gate flow is
  still too manual — next round: a "first time here?" wizard folded into existing
  surfaces, per the declutter rule). The 4-second phantom attempt: likely a slow-speed
  stage crossing; recomputed-at-speed laps now dominate the table, but watch for it.

**DONE 2026-07-20 (round 18 — customer-flow refinement, all four picked via ask):**
- **60-second venue setup** (`nv*` fns, offer banner `#nvOffer` under constatus): shown
  when driving with no saved track within 3 km (autoPickTrack miss). One question
  (CIRCUIT / POINT-TO-POINT — jargon-free), then "park ON the line nose-forward → SET":
  gate placed at GPS position, heading = car heading + 90 (gateEndpoints semantics
  verified: g.heading is the LINE's bearing). Stage asks for finish too. Ends "timing is
  armed — the session starts itself". Dismissable (settings.nvDismissed).
- **Auto-start session** (in onStatus, pre-branch): no active session + fix + v>armSpeed
  + crossedGate(startGate()) → startSession() + banner. In stage mode the SAME tick arms
  checkStage, so the triggering crossing starts run 1. Loop: device gate arms via
  syncGate → first lap recovered by recomputation.
- **READY chip** (`updateReady` in render(), `#readyChip`): one glanceable state —
  "READY — cross the line…" (green) or the ONE fix needed (GPS wait / no start line).
  Hidden while a session runs, while customizing, or when disconnected (CONNECT button
  already speaks).
- **Paddock strip** (`showLastRun` + `#lastRun`, hooked into onLapComplete + checkStage
  finish): "Last lap: 1:47.24 +0.31 [REVIEW]" on the live tab.
- **Leaderboard P-rank** (lbHtml): "You're P2 — 0.80s off P1" header + own row
  highlighted (driverName match, case-insensitive). Unit-tested.
- Spoken lap times already existed (round ~9, `speak`/`spokenTime`, VOICE COACH in MENU,
  default ON) — user never heard them; suspect toggled off or muted phone.
- Full-file node --check + P-rank/heading logic tests all pass.
- Follow-up (user: "don't shoehorn leaderboards"): session-view leaderboard card is now
  OPT-IN — hidden by default (`#lbCard`), summoned via VENUE LEADERBOARD in the actions
  row (`lbShowInSession`, remembered in settings.lbInSession, HIDE button reverts).
  Boards' primary home stays the Tracks tab.
- **First-run checklist** (`renderGettingStarted`, `#gettingStarted` card on Live tab):
  three self-ticking steps — connect (logger/DEMO/phone GPS), driver name [SET], track
  (friend link / auto 60-second offer / Map tab) — plus "then just drive". Ticks off
  from real state (lastLogger, driverName, any track with gates); auto-hides forever
  once complete (settings.gsDone) or on ✕. DOM touched only on state change (10 Hz
  render guard). Unit-tested: fresh-user render + completion persistence.

**DONE 2026-08-17 (round 19 — ARP screenshot: replay declutter + phantom-lap fixes):**
- **Replay bar collapsed**: one calm row (PLAY / speed / BIG MAP / ⚙ VIEW / scope chip);
  all mode+overlay buttons and the legend live behind ⚙ VIEW (`rpOptsOpen`, flex-basis
  100% line break, container already flex-wrap). Corner-G labels now default OFF
  (`replayShowG=false`) — they splattered the map at low zoom; brake/thr points stay ON
  (user values them).
- **Phantom short "laps" (4.91 s BEST, real laps "+105")**: (a) checkStage discards
  finishes < minLapS and re-arms (false trigger: close lines/double-cross); (b)
  renderSvRuns marks saved attempts < minLapS as SHORT, excludes them from bestAll
  (valid = attempts+extra >= minLap). Unit-tested with the exact screenshot data.
- **Honest footnote**: ◦-row source says "logger's recording" only when vintage is
  hires, else "this session's saved trail" (the ARP session's ◦ laps were recomputed
  from the 4.1 Hz phone trail — footnote had claimed the recording).

**DONE 2026-08-17 (round 20 — "delete removed my real laps": render-path unification):**
User deleted the SHORT phantom attempt → the two ◦ recovered laps vanished → looked like
a mass delete. NOTHING was deleted: ◦ rows are DERIVED from the recording each view; the
bug was deleteAttempt re-rendering via bare renderSvRuns(s) (attempts-only path), which
drops sectors + ◦ rows. THE MODEL, now written at the code site: (1) s.attempts = stored,
live-timed, the ONLY thing DELETE touches; (2) recomputed laps = derived, undeletable,
regenerate every open; (3) every re-render goes through `rerenderRuns(s)` → unified path
when the analysis is open (guarded by `anaLapsSess` against stale laps from a previously
open session). Both bare call sites replaced (deleteAttempt keep-in-step + openAna).
Delete confirm now states the semantics ("only this live-timed entry; ◦ rows always
stay"). Incident simulated in a unit test: ◦ rows survive deletion, best intact.

**DONE 2026-09-01 (round 21 — full review fixes, app + backend only; NO reflash):**
Driven by `REVIEW-2026-09-01.md` (repo root). Everything below was verified with a
headless-Chrome demo run (fresh install → 60-second setup → auto-started session →
3 laps → END → debrief → History → session view) plus in-page unit tests.
- **One lap truth.** `detectLaps(pts, track)` is the ONLY lap detector (session
  view, `analysisLapsFor`, venue memory/PB, leaderboard submit, compare all call it);
  `pairLaps(s, laps)` is the ONLY attempt↔recomputed pairing; `sessionBest(s)` /
  `sessionLapCount(s)` are THE headline numbers (fastest valid line-timed attempt,
  phantoms < minLap ignored; recomputed only as fallback). History card, debrief,
  venue PB and the session view now agree by construction (demo used to show 3
  laps/0:36.57 vs NEW PB 0:37.39/2 laps). `unifyLapsTable` ALWAYS renders the merged
  table for a saved session — the second "analysis" table is gone for good.
- Sectors consume split crossings in order; a missed split voids the sector it
  ends AND the next one (they used to merge silently). Offline stage detection has
  the same min-run guard as live. Lap rows are sliced by binary search, not filtered.
- **Directed gates.** `g.dir` (travel heading) — set by the 60-second setup from the
  last heading seen while MOVING, learned by any other gate from its first crossing
  at speed in a session, rotated with the line, FLIP/SET ONE-WAY button in the gate
  editor. `crossedGateU`/`gateCrossTimes` ignore wrong-way crossings once `dir` is
  known (paddock returns, reversing on the grid).
- **Stage timing on the logger clock.** `stNow()` = `st.ms` when the firmware sends
  it, else `performance.now()`; `crossTimeAt(u)` interpolates the crossing inside the
  tick. `checkStage`, splits, live accel brackets and `acceptFix` all use it.
  Reboot (clock going backwards) resets the run cleanly.
- **Driver screen.** `body.insession`: checklist + venue offer hidden, full-screen /
  OBD / status pushed below END SESSION; checklist self-retires once any own session
  has laps; "Session started itself" banner cleared on END; ▶/■ glyphs on the button;
  header track name truncates instead of wrapping; sheet header prefix "Place mark
  on" only on the map-tap sheet; min touch height 38–42 px on minib/mapfab/header.
- **Security/privacy.** `esc()` on every interpolated external string; imports go
  through `sanitizeBundle` (types, ranges, lengths). Backend rewritten:
  `session.mjs` validates shape server-side, caps at 6 MB (client cap 5.5 MB —
  Netlify rejects >6 MB before our code), per-IP rate limit (30/h), stores the
  uploader's `settings.installToken` in blob metadata, `DELETE /api/session/:id`
  with the token revokes a link (REVOKE SHARE LINK button; `s.shareId`). Uploads
  strip trail points > 2 km from the start line and say so in the confirm.
  `leaderboard.mjs`: one blob per (key, driver); a name is owned by the first
  token that posted it (409 → pick another name); slower re-posts don't overwrite;
  plausibility floor (lap length ÷ 70 m/s); token never returned on GET.
- **Perf/robustness.** `saveDb()` coalesces writes (400 ms, flush on hide/unload,
  `saveDb(true)` at session start/end); `_`-prefixed scratch never persisted; hex
  LUT in `onTelemetry`; replay map on canvas, ≤6k drawn vertices, 8 g-colour bins,
  no raw-transition dots on long unzoned outings; `Math.min(...)` spreads over big
  arrays replaced; `#FILE` bad-size guard; BLE `send()` is a serial queue with
  retry ("GATT operation in progress" dropped the second of gate+cooldown);
  fetched `.BIN`s are saved as the session's hi-res (no re-download, no re-pause);
  auto-fetch never runs while a session is active; g-g card hidden when the data
  has no longitudinal g; coach peak-g is a 0.25 s mean, braking-zone copy no longer
  claims the longest zone is the place to brake later.
- **Offline shell.** Leaflet served from `dashboard/vendor/` (CDN fallback via
  onerror), `dashboard/sw.js` caches index + vendor (network-first index), and
  `mapsReady()` shows a note instead of throwing `L is not defined`.
- Known follow-ups (not done): distance-aligned lap compare (still by fraction),
  per-corner table, trails in per-session storage keys, esbuild split, in-app
  self-test menu entry. Firmware items from the review are untouched.

Deploy: upload `index.html`, `sw.js`, `vendor/leaflet.js`, `vendor/leaflet.css`,
`netlify/functions/session.mjs`, `netlify/functions/leaderboard.mjs` (all under
`dashboard/`). No reflash.

**DONE 2026-09-01 (round 21b — "doesn't reconnect when the screen comes back"):**
Root cause: on wake, `rxChar` was STALE — Android had dropped the link while the
screen was off but Chrome delivered `gattserverdisconnected` only after resume
(sometimes never), so the wake handler took the "still connected" branch and no
reconnect ran. Plus every `wireUpDevice` added ANOTHER disconnect listener, so
repeated drops fired stacks of overlapping reconnects. Fixes (index.html only):
- Wake handler checks `bleDev.gatt.connected` and treats a dead link as dead
  (`linkLost` → `reconnect("wake")`), otherwise arms the watchdog.
- **Link watchdog**: connected + visible + no packet for 5 s (status is 10 Hz) →
  `gatt.disconnect()` + reconnect. `lastPktAt` stamped in `onBleChunk`.
- ONE `reconnect(why)` path (mutex, 8 s timeout, 1→2→4→6 s backoff) used by the
  disconnect event (immediate), wake, watchdog and the 6 s safety-net tick.
  Disconnect listener attached once per device (`dev._rlWired`); wake lock is
  kept if a session is active (a dropped link must not also let the screen sleep).
- **KEEP LINK ALIVE (SCREEN OFF)** — MENU, opt-in, default OFF: loops an inaudible
  30 Hz tone (`KA_WAV`) while connected / in a session so Android treats the tab
  as playing media and does not freeze it; Media Session shows a notification
  whose pause = off. Platform truth: this is the ONLY thing a web page can do;
  OEM battery managers can still kill it. A native/Capacitor build with a
  foreground service + native BLE is the real fix (HANDOFF §8.6 trigger is met).
- Proper PWA: `manifest.json` + `icon-192/512.png` + theme-color; sw.js v2 caches
  them. "Add to Home screen" now installs a standalone offline app, not a bookmark.
Deploy: upload `index.html`, `sw.js`, `manifest.json`, `icon-192.png`, `icon-512.png`.

**DONE 2026-09-01 (round 21c — SOURCE OF TRUTH = the logger):**
User's core complaint: phone data and logger data recorded side by side and shown
differently. Now MENU → "Source of truth": **LOGGER RECORDING** (default) or PHONE
LIVE TIMING. `truthIsLogger(s)` = logger mode AND the session has the logger's
full-rate data (`sessionVintage==="hires"`: streamed live or fetched .BIN). Under
logger truth every number — lap times (paired attempts DISPLAY the recomputed
time, live time in small grey), sectors, best, debrief, PB, History card — comes
from `detectLaps` on the recording; attempts the recording can't confirm are
greyed "NOT IN LOG" and never own BEST; `s.debrief.src` records which mode folded
it and a session re-folds when the recording arrives (fetch path) or the mode
changes. Without a recording the live numbers show as "Provisional" until pulled.
PHONE mode = the previous behaviour. Verified in the harness by promoting the demo
trail to hi-res: shown times, debrief and sessionBest all switch to the recomputed
figures. Deploy: upload `index.html`.

**DONE 2026-10-27 — timing accuracy round** (`app build 2026-10-27 · gps clock`; reflash for the firmware half)
- **GPS clock** (`gpsClock`): every G record carries the receiver's iTOW (exact fix time) beside the
  logger's `millis()` read time, which is late by serial transfer + any flash/BLE stall (0–20+ ms,
  varying). The app now times on `tm = iTOW + min(ms − iTOW)` over a ±3 s neighbourhood (reads are
  never early; week rollover unwrapped; rows >300 ms off left alone). Used by `buildHiRes`,
  `truthSamples`, `detSamples` and the .BIN parser. Raw `ms` is kept for backfill bookkeeping.
  Firmware does the same live (`GpsUbx::gpsToMillis`: running minimum offset, +1 ms/s creep, reset on
  a >1 s jump; `fix.timeMs`, used by `laps.h`; only when NAV-PVT validTime is set).
- **Standing starts** (`refineLaunchCross`): a start-line crossing within 6 s of standing still, below
  12 m/s, is re-timed as: distance from the AVERAGED staged position to the line, then the moment the
  integrated Doppler speed covers it (sub-step solved with constant acceleration). Simulated 300 launches
  with σ 0.15 m position noise: 24 ms RMS → 3.6 ms RMS. Used for loop first laps and point-to-point starts.
- **Official time** (`officialTime`, ⏱ on a point-to-point run in the session view): Δ = ours − official
  moves the start line to where the car was Δ s after crossing it (or the finish line on, if ours is
  shorter); stored as `track.beamCal`; every run re-times on open.
- **Motion sensor**: `alignImu` fits the rotation (or rotation + mirror) that maps (ax, ay) onto GPS
  forward g (dv/dt) and sideways g (v × turn rate) and applies it when the fit is good; run detection now
  uses GPS-derived sideways g (`gpsLateralPeak`, 1 s average ≥ 0.3 g), independent of mounting.
  Firmware sets the LSM6DS3 to ±8 g, 52 Hz ODR, 50 Hz anti-alias (was ±16 g, 416 Hz/100 Hz polled at 50 Hz).
- **Quality**: the app reads hAcc from G records (it always was logged); a lap with hAcc > 4 m near a
  line shows "weak GPS". Firmware decodes sAcc/headAcc/pDOP (not logged yet — no format change).
- **Fixed**: `g.heading||90` turned an exactly-north line 90° (`??` now); demo positions now integrate
  the speed like a receiver (trapezoid), and the demo reads fixes with realistic jitter and real iTOW.
- **Tests**: tests/app accuracy.mjs, launch.mjs, official.mjs, imu.mjs; tests/firmware/run.sh (stub
  compile + GPS-clock lap test). All simulated — FIELD_TEST 0A is the first real check.
- **Not done**: GPS/IMU fusion (wait for 0A numbers); logging sAcc etc. (needs an RTL format change);
  a more compact record format for the 2 MB flash; firmware still not compiled with the real toolchain here.

**DONE 2026-10-27 (b) — memory, day timeline, splits** (`app build 2026-10-27b · day timeline`; reflash)
- **Logger memory**: IMU rows now go at the midpoint after each GPS row (`imuDueAt`; 25 Hz I + 25 Hz G
  = an even 50 Hz from the 52 Hz sensor). Was 50 Hz I on top of the G rows: 75 reads, a third duplicates.
  ~1,450 B/s instead of ~1,875: the 2 MB holds ~24 min of driving, not ~18. Status gains `fk` (free KB,
  refreshed every 10 s) and `lx` (forward g). The link sheet shows "about N min of driving left"; a strip
  warning fires only when < 5 min AND the phone is behind (`memoryWatch`, `phoneCaughtUp`).
- **Live g readout** uses the mounting rotation learned from this logger's recordings
  (`settings.imuAlign`, `liveLatG`).
- **Day timeline** (`dayTimelineSegs`, `dayTimelineSvg`, `tlTap`): one strip per day — parked (still ≥ 60 s),
  moving, runs (solid = confirmed, outline = not yet); tap a run for its laps/best. On the Today card
  (refreshed every 30 s) and at the top of a saved day's session view. Sessions now save `ms0` (device-ms
  base of `s.track`) and `clk` {dev, wall} for the clock labels.
- **Splits from corners** (`splitsFromCorners`, button in the session view's sector card when a track has
  none): 2–4 splits (≈ lap/14 s − 1) on the straights between corners of the best lap, nearest equal
  fractions of the lap; directed, square to the path.
- **Fixes**: "TIMING LAP n" used the logger's count (could read 9 with 12 laps done) — now the day's;
  session summary says runs for point-to-point.
- **Tests**: tests/app memory.mjs, splits.mjs; days.mjs checks the timeline.

**DONE 2026-11-24 — THE OVERHAUL** (`docs/overhaul/` has the research, audit, spec and review)
Owner asked for a complete overhaul: ease of use/flow, useful information, layouts that sync
when several sit in one area, easy connect/stay-connected, knowing where data is, customisable
data, and comparing with other drivers (groups). Defaults taken without him (he said "keep
going"): Android logs, iPhones view only; groups = QR + 6-char code, no accounts; build step.
- **Source split + build step.** `dashboard/src/` (shell.html, body.html, styles.css,
  js/NN-*.js plain scripts concatenated in order — globals preserved) → `node dashboard/build.mjs`
  → `dashboard/index.html` (also bumps sw.js VERSION). NEVER hand-edit index.html. New features
  go in new numbered files: 25-layouts, 26-groups, 27-data, 28-verdict.
- **Tests run on Windows** (local Chrome; `tests/app/run-all.mjs` discovers every suite +
  `tests/backend/*.test.mjs`; 14 suites green on the merged build). Tests are MUTED (Chrome
  --mute-audio + speechSynthesis stubbed) — the voice coach used to read demo lap times aloud
  through the PC speakers.
- **Design: "Pit board"** (SPEC §1, research.md numeric specs): Sun theme default (pure ink on
  white, ≥7:1), Night theme; system fonts (Anton/Google Fonts dropped → works offline); timing-tower
  colours with words — purple PB, green faster, amber slower, red stop. Status strip (link word →
  Connection centre, venue·layout chip → picker, data indicator, ⚙) + bottom nav DRIVE · SESSIONS ·
  TRACKS · GROUP. ACCEL moved under Settings → Advanced.
- **Drive pages** (settings.drivePages per discipline): presets Lap / Autocross / G / Group, 1–3
  slots, channel picker, swipe ≤3 pages, edit only while stationary (long-press). END is
  press-and-hold 0.8 s (endSession() still callable directly).
- **Connection centre**: unit, history, GPS, logger memory, keep-alive, forget/pick another;
  reconnect backoff 0.5→8 s inside the ONE reconnect(why) path; fw≥3: BLINK + NAME THIS LOGGER.
- **Venues → layouts** (25-layouts.js; `db.places` + `track.venueId`, db.venues PB memory
  untouched): reference driven line per layout, `matchLayout` = length ±25% + discrete Fréchet
  (direction-aware). Stage finish counts only after 0.6× reference length; a run matching another
  layout gets "This looks like X. Switch?" — never silently re-timed. Arrival picks the last-used
  layout; a group course wins. Fixed: shared-start fake runs/PB, import overwriting a different
  layout (now merges only on matching geometry ≤10 m), opening an old session switching db.active.
- **Data centre** (27-data.js): dataLocation/dataPips (LOGGER / PHONE FULL|10 Hz / SHARED) on
  cards + session view, Sessions banner "N only on the logger — COPY NOW" (verified copies: byte
  count + parse; raw .BIN kept in IndexedDB; app never sends `erase`; dataEraseCheck gates any
  future erase), one EXPORT sheet: CSV, VBO (minutes, longitude +W, UTC from iTOW − 18 s), GPX,
  raw .BIN, share file/link. docs/log_format.md rewritten for the XIAO schema.
- **Groups** (26-groups.js + netlify/functions/group.mjs, Blobs store "groups", routed by
  config.path /api/group): create → QR (in-file encoder, test-verified) + code; join by QR/code/
  `#g=CODE`; admin sets the course (imported + selected, settings.groupCourseTrackId); best +
  sectors auto-posted after confirmed laps/runs and at END (offline queue); session shared at END
  if groupShareLaps (default ON) → s.groupSid; board with own row pinned, gaps, "updated hh:mm",
  30 s poll; tap a member → compare. groupLiveSummary() feeds the Group drive page. 14-day expiry,
  name ownership by installToken, rate limit, tokens never returned.
- **Verdict + coach** (28-verdict.js): per-corner analysis with laps aligned to the reference by
  DISTANCE; computeOpportunities → ≤3 {corner, seconds lost, cause, fix}, sorted; verdict strip
  under the map (best, gap to PB, worst corner, one sentence); folded corner table; top
  opportunity in the debrief. The bad "longest braking zone → brake later" copy is gone.
- **Firmware v3** (needs a reflash): `blink` (blue LED 4 s), `name TAG` (NAME.TXT →
  RaceLogger-TAG after power-cycle), fw 3 in status; plus: no nested BLE writes (spliced/duplicate
  #T batches), IMU beat re-sync, heading wrap, gyro clamp (±500 dps config vs int16 centi-dps field
  wrapped), I-row write failure rotates, USB drive "no medium" while a log is open. COMPILES via
  arduino-cli (tools/, gitignored; `sh firmware-xiao/build.sh`): 176 KB flash / 19 KB RAM. The Seeed
  core breaks on sketch paths with spaces — build.sh compiles from a temp copy.
- Not done / next: hardware validation of everything (FIELD_TEST §00); Capacitor only if the
  7-unit day shows screen-off drops, chooser confusion or iPhone loggers (research §5).

**DONE 2026-11-25 — overhaul review + fix round** (`docs/overhaul/review2/findings.md`, ~100 findings,
19 sections, fixed in 5 parallel groups; tour script `docs/overhaul/review2/tour.mjs` re-shoots every screen)
- Drive pages now on ONE LAP TRUTH: best = sessionBest(activeSession()), last = today's list, delta vs
  that lap (was the logger's own st.b — told the driver +0.05 when he was 1.9 s off). tests/app/drive.mjs.
- Colour tokens re-cut so every text/field pair is ≥7:1 (Sun green field #19C266 + black, red #A8150F +
  white; Night purple #BB8EF2 + black). Sheets z-index 3500 (export was opening BEHIND the session view).
- Run card: confirm/not-a-run/flip right under the time (were under the END band); RENAME; layouts named
  by shape/length ("Elsiesriver · 760 m loop"), never by date — old date names migrated, typed names kept.
- One formatter (29-format.js): lap times round half-up to hundredths everywhere; one locale clock.
- Data pips: ink on white + coloured bar, ON LOGGER / PHONE: ALL|PART / SHARED; CONNECT & COPY; storage
  warns ≤3 days left; a shed full-rate copy flips the pip to PART; whole sessions are never silently dropped.
- Connection centre: state → action → checks → options; diagnostics behind Details; "Keep timing with the
  screen off"; reconnecting note on DRIVE ("still recording; laps will catch up").
- TRACKS opens on venues → layouts (EDIT LINES drills into the gate editor); group board at spec sizes,
  labelled gap columns, one course name; member compare leads with one sentence ("Amy is 0.58 s slower —
  most of it in T2"); compare uses the runs table's lap numbers; shared sessions coached in 3rd person.
- tests/app/run-all.mjs auto-discovers suites; 15 suites + backend, all green.

**DONE 2026-11-25 (b) — review 3 + fix round** (`docs/overhaul/review3/findings.md`: review2's 55 P1/P2 →
45 fixed / 9 partly / 1 not; then fixed in 3 groups; 326 checks green)
- Held ("which layout?") days: the "whole recording as one lap" fallback in runAnalysis is flagged `whole`
  and is never a lap — no phantom 13:39 BEST; `sessionHeldPending(s)` blanks extras/verdict/compare while held.
- Run card shows the confirmed numbers (`runTruthTimes` times the proposed lines exactly like confirmRun).
- DRIVE: the strip chip is THE layout control; the hero shows PB here / last time / layout drawing; DECIDE
  card after END on a held day; result card only for the selected layout; each fact once; RUN wording on
  point-to-point; page counts consistent; START neutral until connected with a fix; pill shows a state.
- Accel 0–100 of 0.76 s was a bracket armed by the session-start reset (prev speed 0 → rolling at 88 km/h);
  brackets now need two consecutive readings, no gap/reset/clock jump, ≤2 g average (tests/app/accel.mjs).
- Course name goes out as the place (SET COURSE waits ≤4 s for the town); venue name = town unless named;
  shared sessions show FROM <name>; rate jargon replaced by FULL / PART DETAIL; accel/video/paddock-layout
  screens restyled; one GPX export; build label from the build stamp.

**DONE 2026-11-25 (c) — storage, self-test, compare**
- **Full-rate copies AND closed sessions' 10 Hz trails live in IndexedDB** (see §7.8): verified
  read-back migration, quota-based shedding (full copies first, then trails), persist() requested,
  live day batched every 5 s, localStorage fallback; pips stay honest (PART/NONE). tests/app/storage.mjs.
- **In-app self-test** (Settings → Advanced → RUN SELF-TEST; 00-sandbox.js + 30-selftest.js): a sealed
  copy of the app in a hidden iframe (in-memory storage, prefixed IDB, no network/BLE) runs demo days,
  one lap truth, session view, compare, exports, an old-format import, layout matching, group board, QR;
  proves the owner's data is byte-identical; SHARE REPORT. Refuses during an active day.
- **Compare rebuilt** (20-compare.js, css/fix-k-compare.css): one headline sentence with the gap and the
  corners where it's made (incl. "before T1"), corner strip with GAIN/LOSE chips, map + speed + gap on ONE
  distance cursor (lap B aligned to A by distance, not fraction), big lap pickers → sheet (this session ·
  other days at this layout · group members), third person for others' laps. tests/app/compare.mjs.

**DONE 2026-11-26 — DRIVE status, updates, field guide**
- DRIVE answers "ready?" (one row of status dots LOGGER · GPS · COURSE · LINE — detail word only when
  not OK) and "where am I?" (one compact stage line: IN PIT / TO THE LINE / ARMED "94 m to the line" /
  TIMING LAP n + thin course-progress bar / BACK TO PIT / RUN DONE …; 31-drive-status.js). Owner rule:
  static status stays small; the space goes to what changes. HOLD TO END 76 px.
- Firmware v3 gains Adafruit BLEDfu (buttonless legacy DFU) + build id `fb`. Release = `release.sh`
  → dashboard/firmware/. USB path: `update.html` one-click updater (Chrome/Edge on a computer, Web Serial 1200-baud touch
  + nrfutil serial DFU, 33-usbdfu.js, byte-identical to nrfutil's trace) — the cases are glued shut,
  so nothing may need the reset button; UF2 double-tap is only a "case open" footnote. In-app path:
  Connection centre → UPDATE LOGGER (32-dfu.js). FIRST-BOARD TEST before telling friends: USB-flash
  v3; bump FW_BUILD to 2, release, deploy; Forget + reconnect; UPDATE LOGGER; watch reboot →
  (auto-reconnect or "pick AdaDFU") → 100 % → "Updated" → reconnects with no update offered; repeat
  from a phone paired before this version ("allow and continue"); power off mid-update → error
  screen; unplug/replug and the one-click USB page (update.html) recovers it — no button. Unproven: erase timing (30 s wait), .dat checks, Android pacing.
- `guide.html`: field guide for friends (setup, mounting, a day at the track, reading the screens
  with annotated screenshots in dashboard/guide/, troubleshooting, updating, privacy); linked from
  Settings and the getting-started card; cached by the service worker.

**DONE 2026-11-27 — bench debugging on the owner's logger (fw 3 builds 2–5)**
- Tool: `firmware-xiao/rlconsole.py` (venv tools/pyenv: bleak + pyserial) — scan / watch / cmd /
  diag / sky (BLE or --usb) / usb / flash <zip> [--wait] (USB 1200-baud touch + nrfutil) / ota.
- b2: BLEUart notify() silently truncates writes > 247 B (TXD max_len) → the ~330 B status lost its
  tail + newline and the app never parsed a line. bleWriteLineRaw writes ≤200 B chunks.
- b3: `format YES` (Elm Chan FatFs f_mkfs, FAT12 — SdFat can't format < 6 MB) + app REPAIR MEMORY;
  the USB drive is read-only to a PC so a corrupted FS (sd:0) can only be fixed on the logger.
- b4: `diag` (MON-VER, MON-RF/HW, NAV-SAT, NAV-STATUS, CFG-VALGET), `gpsreset`, GNSS database
  backup (MGA-DBD → /GNSSDB.DAT, restored at boot), USB serial commands. A boot-time flash read
  racing USB MSC wedged the board → every setup() flash read now happens before MSC starts.
  Finding: module/config/RF healthy; "0 sats for 34 min" = cold start (no backup) under marginal sky.
- b5: hardware watchdog (8 s; only with bootloader ≥0.6.0, which feeds it in DFU mode; `rr:"wdt"`
  in status after a watchdog reset — it fired once on the bench in the first minute after a flash
  while being probed over USB; not reproducible since), phone-assisted start (`aid` → MGA-INI
  time+pos; accepted, but no help indoors without decodable ephemeris), GPS health `st`/`cn` →
  "tracking N · needs sky". 199 KB flash, 51 KB RAM. All 23 app suites + backend + stubs green.

**DONE 2026-11-27 (b) — layout identity, RTL2, groups with several courses, link hardening**
- **layoutUid** on every layout (migrated): carried in track links, group courses, session bundles; an
  import with a known uid updates exactly that layout, without one it merges only if start/finish +
  splits + outline/reference line all match. PBs never move. Group boards AND the venue leaderboard key
  by `lid-<uid>`; old start-line boards are still read/merged. A mid-day "Switch?" keeps earlier laps
  on their layout (`s.layoutParts`, `sessionBestOn`/`sessionLapCountOn`, per-layout tables).
- **Groups:** a list of up to 8 courses (newest current; re-set updates in place), course picker +
  per-course boards. **Tokens are stored as salted SHA-256** (`h1:`) in group/leaderboard/session blobs;
  raw legacy tokens verify once and are rewritten. Optional env `RL_TOKEN_SALT` — set it BEFORE the first
  deploy of this version or never: changing it breaks every stored hash ("name taken", can't revoke).
- **BLE link:** one connect attempt per device (callers join it; no duplicate notification listeners —
  a race used to process every line up to 5×), writes retried with a 4 s write timeout; start/hires
  re-sent, gate re-synced, user commands surface "Couldn't send…". Connection log (Details → COPY LOG).
  "Keep timing with the screen off" is ON by default during a day (`settings.screenOffTiming`).
- **RTL2 log format (fw 3 build 6):** `H` GPS records (51 B) add Doppler velN/E/D, sAcc, headAcc, pDOP,
  fix flags; RTL1 still read everywhere, readers switch per record type. ~20.6 min per 2 MB (was 24.1).
  Doppler crossings (36-doppler.js, racetel.py): sim 4.3→1.5 ms RMS on white noise, 12.3→11.5 ms with
  realistic wander, skewed standing-start line 32→4 ms. docs/log_format.md updated.
- After END the day-finder only pauses 3 min (line auto-start still 20 min).

**DONE 2026-11-28 — review 4 + performance round**
- Review 4 (docs/overhaul/review4/findings.json): 0 P1 / 18 P2 / 18 P3, all fixed in two groups —
  DRIVE says each fact once, ready row one line with 48 px targets, performance line on the logger's
  clock (no burst rates; blank on link loss), landscape START/END side column; MAP drawer/name/length
  de-duplicated (`layoutLenText`), session cards ~120 px, informative default compare pair, RUN
  wording on point-to-point, group course list/ADD only when needed, `groupCourseNotice()` on DRIVE,
  self-test + line sheets on the design system. Field guide refreshed (MAP tab, courses, log, updates).
- Performance (docs/overhaul/perf/results.json → results-after.json, 4× CPU): no long tasks while
  driving (was the per-lap save), status tick 4.8→2.1 ms, lap tick 35→13 ms, END responds in 1 ms
  (staged), 30 days of history fit (was ~6), cold start TTI 968→540 ms, long session view settles
  1.95→1.15 s. Known: first History open with 30 days ~0.6 s; END on a 40-min day still two ~0.5 s
  tasks (debrief/venue memory re-time the full recording). → FIXED (perf2): `analysisLapsFor` is memoised
  (session id + data version) and END analyses once in yielded steps shared by venue memory, debrief and
  group post (8 tasks of 72–111 ms at 4×); data arriving after END is no longer added to the day. Sessions
  tab draws the first 6 cards in the tap, the rest in idle batches, and only re-renders changed cards.

**DONE 2026-11-28 (b) — offline, security, messy days, jamming monitor**
- **Offline PWA** (tests/app/offline.mjs over http://localhost): boots, times, ENDs, reviews, exports,
  guide/update pages — all with no network after one online load. SW registration moved to
  37-offline.js (also on localhost); only ok same-origin responses cached; navigation falls back to cache
  after 4 s; the app asks for an SW update on foreground (≤ every 30 min) and shows "updated — REOPEN"
  (never auto-reloads). Map tiles show a plain background + "Map pictures need signal" offline.
- **Backend security** (tests/backend/security.test.mjs): share-id alphabet bug fixed (~1.2% of links
  were broken/"undefined"; old long ids still open), upload caps (≤300k samples, ≤6 MB stored), IPv6 /64
  rate limits + strong-consistency Blobs + site-wide upload ceiling, leaderboard rate limit + 300 names
  per board, group-code guessing paused after 40 misses/hour, daily `sweep.mjs` (scheduled) removes
  expired groups and old rate-limit records, JSON-only writes (415), constant-time token compares, crash
  paths (`__proto__`, deep nesting, bad URI) return 400/500 without internals.
- **Messy days** (tests/app/messy.mjs, 13 scenarios via demo-emulator hooks; 9 failed before): DRIVE
  never says TIMING while creeping/parked/stopped; fw v2 laps with a ≥3 s stop re-measured or dropped;
  the full-rate recording overrules logger laps it covers (`s.notLaps`, tags nolap/cut); GPS outliers
  (`gpsGoodIdx`) skipped by every line crossing; logger reboot → one clock offset keeps the day's time
  running (saved with the day); shortcut laps (< 0.85 × course length) flagged `cut`; confirming a
  reversed course splits the day; standing start on a skewed line measured along the launch; only OUR
  logger (device id/name) feeds a day (`isOurLogger`, `foreignLogger`).
- **Firmware build 7:** GPS jamming monitor on (CFG-ITFM-ENABLE) → diag shows "jamming ok".
- **Firmware build 8:** laps.h restarts the lap on a crossing when the current lap never reached ~8 m/s or
  had a ≥3 s stop (point-to-point: the run is dropped) — grid creep, park-on-line, stop-and-go no longer
  make device laps; checked before the 10 s double-trigger rule. Desk tests: 7 scripted drives
  (clock_laps.cpp). Demo emulator mirrors it for fb ≥ 8; `FB=8` env runs app suites as build 8. Known gap:
  a slow lap that speeds past 8 m/s before the line still counts (phone backstop covers it).

**DONE 2026-11-28 (c) — group day at scale** (tests/app/groupday.mjs: 7 phones + viewer on ONE address;
tests/backend/groupday.test.mjs: a 6-hour day on a fake clock). Member writes are limited per TOKEN
(300/h), anonymous actions per address (joins 120/h, create 12/h), uploads per token 30/h → per address
120/h → site 400/h; members prove membership (headers on reads, body on writes) and skip the code-guess
pause; a refused upload no longer holds the time back (trace retries in 5 min); the board polls every
30 s on any tab (DRIVE position + course switch); course-name sync compares against the server-stored
name; a group course never merges into a layout another listed course uses. Ship functions + app together.

**DONE 2026-11-28 (d) — live ghost / reference lap** (40-ghost.js, css/gh-ghost.css, tests/app/ghost.mjs)
- DRIVE chip "REFERENCE vs Sam 1:02.4 ▾" (only when there is a choice) → sheet: session best (default, unchanged),
  best today (today's sessions on this layout), my best on this layout (stored sessions), group mates' shared bests on
  THIS course's board. Own laps by layout attribution (trackId / layoutParts), group rows by board key, then the trace
  must pass compareLines against the layout's reference line. Picked trace cached in localStorage `rl_ghost` per
  layout key (lid-uid): nothing fetched while driving. A stored best today has since beaten → today's best is used.
- updateDelta (11-status) now projects the car onto the reference polyline and interpolates time (was nearest
  sample, ±0.05 s at 10 Hz) — for every reference incl. the default; a reference swapped mid-lap re-seeds the
  window by plausible lap time. Predicted = reference time + delta. Drive pages label "VS SAM 1:02.4" /
  "PREDICTED VS SAM"; DRIVE gap "now +0.4 s vs Sam" + "S1 +0.35" sector gap; voice split calls use the
  reference's time at each split. Ghost car (hollow purple ring) on the MAP tab and DRIVE mini map.
- Not done: group mate's newer best isn't auto-refreshed into the cached pick (re-pick); no ghost in replay/
  session view; stage (point-to-point) delta still hidden on the drive pages as before.



**DONE 2026-11-28 (d) — PERFORMANCE mode (drag / 0–100 / braking; branch perf-mode)**
- **Timing core `38-performance.js`** (pure; live and recording run the same code): speed runs (0–60 mph,
  0–100/0–200, 100–200, 60–130 mph + the driver's pairs = `settings.accelBrackets`), distance runs (60 ft, 330 ft,
  ⅛, 1000 ft, ¼, ½ mile: ET + trap), braking (100–0 km/h, 60–0 mph: distance + time), rolling runs outside a
  launch. Launch: a ramp-in fit (force ramps in over r s, then holds) on the GPS speeds, refined by the same fit
  on the IMU's forward g (any mounting angle), the IMU clock matched to the GPS clock over the whole pull. 1 ft
  rollout (distance runs ON, speed runs OFF: `pmRollout`/`pmRolloutSpeed`). Slope = ∫vD / distance (RTL2) or
  altitude vs distance; corrected = v + g·s·t re-solved. VERIFIED needs ≥23.5 Hz, no hole > 0.2 s, ≥6 sats,
  sAcc ≤ 0.5 m/s, ha ≤ 2.5 m, slope within ±2 % — else plain-words reasons.
- Accuracy (tests/app/perfmode.mjs, synthetic truth): 0–100 worst 13 ms (hard, IMU) / 27 ms (soft clutch),
  ¼ ET worst 7–13 ms, trap ≤ 0.2 km/h, 100–0 distance ≤ 0.11 m, slope ±0.03 %; GPS-only launch RMS 22 ms.
  Bugs fixed in the inherited core: straight-line launch fit was ~75 ms late; fixes under 0.5 m/s after the
  launch were skipped (soft-launch rollout 40 ms early); distance runs stopped at the top-speed fix.
- **`39-perfmode.js`**: DRIVE → PERFORMANCE (also MENU → ADVANCED). READY → RUN (elapsed, speed, distance,
  targets as they fall) → result card; spoken; the full-screen dash stays away while it's open; accel bracket
  call-outs muted there. Each run re-timed from the day's recording 3 s after it ends (`src:"rec"`), kept in
  `s.perf` (no day: `rl_perf`). Session view: "Performance runs" card timed from the saved recording.
  SHARE TIMESLIP = 720×1080 PNG via `dataShareFile`. Saved fixes now keep `sv` (and `alt` when no vD).
- Not done: reaction-time tree, density altitude/weather (matrix rows), video of a run.
Deploy: upload `dashboard/index.html`, `dashboard/sw.js`, `dashboard/update.html`, `dashboard/guide.html`, `dashboard/guide/`, `dashboard/firmware/`, `dashboard/_headers`, `dashboard/netlify/functions/group.mjs`
(new; same Blobs setup as the others) — or push the repo; + reflash firmware for v3.

**DONE 2026-11-28 (e) — PERFORMANCE mode extras: reaction-time tree, weather / density altitude / J1349, spoken summary (branch perfx)**
- **`46-perf-tree.js`** — optional drag tree on the PERFORMANCE screen (Settings card there: off / Sportsman .5 / Pro .4,
  beeps on/off; `settings.pmTree`, `pmTreeBeep`). READY → auto-starts after a random 1–2.5 s (START TREE button; tap
  the tree to cancel) → full-screen black overlay, big bulbs (stage, 3 ambers, green, red), Web Audio beeps scheduled
  ahead (minus `outputLatency`) to land with the lights. Moving on the ambers = RED LIGHT at once; the run's verdict
  is final. R/T = from the green to where the ET clock starts (1 ft rollout point on distance runs; first movement
  otherwise), so PACKAGE = R/T + ET. Clock: the launch is 38's IMU launch on the LOGGER clock (`run.tOn`; 38 now also
  returns `lat` = the receiver latency the IMU fit measured — kept as `settings.pmGpsLat` for GPS-only launches); the
  green is mapped phone → logger with the fastest status arrival of the last 30 s (`ptSyncNote` from 11 onStatus;
  same idea as 21 noteArrival/minArrOff) + 6 ms Bluetooth + 25 ms screen (both unmeasurable one-way; stated ±).
  Typical ± ≈ 0.016–0.02 s shown with every R/T. Demo: the tree runs on the demo logger's clock, zero link latency.
- **`47-perf-weather.js`** — per run: temp / station pressure / RH → ρ (dry + vapour, Buck), DA (ISA), SAE J1349
  (2004: 1.176·(99/pd)·√((T+273)/298) − 0.176). NB J1349 = 1.000 at 25 °C / 99 kPa dry; an ISA standard day is
  0.954 (DA 0). Corrected: distance ET ÷ CF^⅓, trap × CF^⅓ (Hale), speed runs ÷ CF, braking none. Open-Meteo
  current (online, cached 15 min per ~1 km spot); offline → `wx.pending`, filled from `past_days=92` hourly on the
  `online` event / PERFORMANCE screen / app start. Only rounded lat/lon are sent (no date, no cookies/referrer).
  Manual entry (EDIT/ENTER WEATHER on the card). `pxWxFetch` = test stand-in; the demo never fetches by itself.
- **`48-perf-card.js`** — hooks 39 calls: R/T + package + weather + J1349-corrected values on the result card, run
  lists (also the session view: tree/wx merged from `s.perf`) and timeslip rows (R/T first, PACKAGE, DA, air, CF,
  corrected). End-of-run spoken summary, one sentence through `speak()` (voice setting respected).
- Tests: `tests/app/perfx.mjs` (RT within 20 ms over 6 phone↔logger clock offsets incl. a fastest trip ≠ the assumed
  one, all inside the stated ±; red light; package; GPS-only with learned / nominal latency; sync window; tree
  timing; DA/CF vs independent NWS formula + hand J1349 (35 °C/1000 hPa/50 %: 3076 ft vs 3092, CF 1.042); URLs;
  UI: Sportsman tree run, RT/package/card/list/timeslip/speech, online weather, offline red-light run → pending →
  online → filled; manual entry). Whole suite passes (offline.mjs alone takes ~4 min — run it in a small batch).
- Not done: video of a run; a firmware "ping" (round trip) would replace the assumed Bluetooth trip with a measured
  one; the screen lag (25 ms) is a nominal guess per phone — a per-phone calibration could be added.

**DONE 2026-11-28 (e) — review5: fresh-eyes review of performance mode, ghost, optimal lap / overlay / histograms (branch review5)**
Drove all three headless at 393×852, sun + night (drag run, a run that never reaches 100, braking, link lost,
end day, session view; ghost vs a group mate, reference swapped mid-lap, offline reload; autocross/stage day,
imperial, overlay of 6 laps incl. another day). Live cost at 4× CPU throttle: ghost choices/chip ~2 ms a second
with 150 stored days; PERFORMANCE re-analysis ~12 ms per 250 ms tick per launch in the 2-minute window. Fixed:
- Ghost: a "best today" pick stayed the reference on later days, labelled "today's best" (now dropped when the
  day changes); a "my best" saved before a newer best ticked the newer lap in the picker (now listed apart,
  "saved on this phone · <day>"). Drive-page labels ("VS TODAY'S BEST 0:36.16", long names) were clipped —
  `dpFitLab` (09) shrinks a label to fit (≥ 16 px).
- PERFORMANCE: the screen froze on READY/RUN when the link dropped (nothing called the tick) → NO DATA state
  (1 s check, `pmLive.wall`); timeslip dropped rows past 14 and put the VERIFIED stamp over the footer (rows now
  scale to fit); trap speed / stop time in result rows were 10 px (now 15 px); a speed pair timed in km/h kept
  "km/h" after switching to imperial (relabelled from its key); runs kept in `s.perf` weren't tappable after a
  reload (no card, no timeslip — `pmFind`); a launch moment refined across a 0.2 s rounding step became a new
  run (said and kept twice — `pmLiveId` matches within 0.5 s).
- Optimal / overlay: a stage day said "Optimal lap" / "Up to 6 laps … tap a lap"; best = optimal was told
  "every quicker piece starts at a speed…" (now "quickest in every piece"); another day's chip clipped to
  "Nov 27 l…" (wraps now); overlay slider 44 px tall.
Regression checks for each in ghost.mjs / perfmode.mjs / optlap.mjs.
Left: session-view performance rows open nothing (no timeslip from there); the ghost car stays where it was
when the link drops mid-lap (as the car marker does); a reverse out of the lanes is analysed as a short launch
(never kept/spoken: no speed or ⅛-mile result); the result card repeats the headline in its rows.

**DONE 2026-11-29 — automatic GoPro GPS video sync (branch gpsync)**
- **`49-gpmf.js`** — in-browser port of `analysis/gpmf.py` + `analysis/overlay.py`: walks top-level MP4 boxes via
  `File.slice` (16 B headers, handles 64-bit `size===1` boxes so multi-GB `mdat` is skipped), reads only `moov` and
  the `gpmd` track's sample bytes (`stco`/`co64`/`stsz`/`stsc`/`stts`), decodes GPMF KLV (`GPS5` + `GPSU`, `GPS9`
  per-sample `days`/`secs`). Converts GoPro UTC → GPS iTOW → session data time (using the session's `tw0` / `gpsClock`
  or raw `.BIN` in IndexedDB, handling Sunday week rollover), refines ±1 s by correlating speed traces; falls back to
  whole-clip speed-trace matching (top-3 coarse seeds + fine 5 ms polish + correlation gate) when a session has no GPS
  time; plainly rejects non-overlapping clips, clips without GPS, and non-MP4 files.
- **Video overlay UI** (`16-obd-video-camera-gopro.js`, `body.html`): auto-syncs when a clip loads, displays
  `Synced from the GoPro's GPS (±0.0Xs)` or the failure reason, keeps manual nudge buttons (`±1 s`, `±0.1 s`, 1 ms
  stored / `0.00s` display precision) and a `RE-SYNC` button. Never overwrites a hand-set (or legacy `s.videoOffset`)
  offset without asking — keeps the manual value and offers an inline `USE AUTO-SYNC` button (`s.videoOffsetSrc`).
- **Tests** (`tests/app/gpsync.mjs`): synthetic spec-built MP4s (GPS5, GPS9 + `co64` + chunked `stsc`, late GPSU
  +0.45 s clean & noisy, no-itow fallback, Sunday rollover, non-overlapping, no-GPS, non-MP4, and a 5.0 GB virtual MP4
  reading only 11.4 KB in 24 slices); all auto-offsets landed within ≤0.4 ms of truth; UI auto-sync, manual-offset
  protection, apply, and re-sync verified.
- Not checked: real GoPro MP4 from physical hardware (synthetic spec fixtures only); `ghost.mjs` has a pre-existing
  midnight-window bug (`Date.now() - 4h` lands on yesterday between 00:00 and 04:00 local time).

**DONE 2026-11-29 — channel choice + math channels (branch mathch)**
- **Channel registry (`50-channels.js`, `css/zz-channels.css`)**: 9 recorded channels (speed, long g, lat g, combined g,
  altitude, vertical speed from `-vD` / `d(alt)/dt`, heading with Doppler/path fallback when raw `hd` is unpopulated,
  GPS accuracy, satellites) + 9 derived channels (distance, lap time, delta to reference, Menger curvature, turn radius,
  unwrapped yaw rate, power-to-weight estimate when `settings.carMassKg` is set, friction-circle use % of session peak,
  braking flag). Metric/imperial units via `settings.imperial`; missing data reports plain-words "Not recorded" instead
  of flat zeros. Telemetry/analysis loaders (`04`, `05`, `18`) now keep `alt`, `sv`, `hd`, `ha` on lap rows.
- **Safe math channels (`50-channels.js`)**: recursive-descent expression parser & vectorized evaluator (no `eval` or
  `new Function`, Map-only identifier/function lookup, nesting/token limits, circular-reference detection). Supports
  `+ − × ÷ ^`, parentheses, `abs`, `min`, `max`, `sqrt`, `pow`, `smooth(x, s)`, `deriv(x)`, `integ(x)`, constants
  (`pi`, `e`, `g0`), and any channel name. Live plain-words validation + current-session value range preview in the
  formula editor, tap-to-insert helper chips, saved to `settings.mathChannels` (and `settings.carMassKg` for
  power-to-weight) via `saveSettings()`. Also accessible from Settings → Advanced.
- **Channel choice across analysis charts**: N-lap overlay (`42-overlay.js`, defaults Speed + Gap unchanged),
  histograms (`43-histo.js`, defaults Speed/Combined/Long/Lat g unchanged + `MORE CHANNELS ▾` for any channel,
  time-weighted bars always sum to lap time), compare lap chart (`20-compare.js`, default Speed unchanged), and a new
  `Lap channels` card (`#chCard` in `50-channels.js`, works even on 1-lap sessions). Theme/unit switches redraw all
  channel canvases (`01`, `15`).
- **Tests (`tests/app/channels.mjs`)**: parser maths/precedence (18/18), plain-words errors (16/16), injection &
  prototype-pollution rejections (16/16), cycle detection; synthetic constant-radius circle (curvature exact `1/R`,
  turn radius `R`, yaw rate across 360°→0° wrap, `lat_g` and `v²·κ/g₀` match `v²/r`, `deriv`/`integ`/`smooth`, imperial
  conversions), accel/brake straight (power/weight with/without car mass, braking flag & `integ(braking)`), delta to
  ref, legacy phone-only missing-data handling; UI create → overlay/compare/histo/lap-channels → reload persistence;
  393×852 Sun + Night screenshots (`docs/overhaul/channels/`) visually inspected and polished. All 36/36 app suites pass.
- Not done / left open: math channels are analysis-only (not yet live widgets on `09-fulldash` drive pages or video
  overlays); arbitrary X/Y scatter plots (beyond G-G) are not included.

**DONE 2026-11-29 — live coaching cues, spoken reference delta, stage live delta/ghost, small fixes (branch coachlive)**
- **Real-time per-corner audio cues (`51-coach-live.js`, `css/zz-coachlive.css`)**: speaks one short cue ~3–4 s before
  entry of a corner that is the driver's focus (`v.focus`) or a saved top opportunity (`v.opportunities`, persisted by
  `updateVenueMemory` and `renderVerdict`), computed by distance along the lap and current speed (e.g. `"Turn 3: brake
  later"`). Max one cue per corner per lap, ≥2 s silence after any speech (logger-clock aware so accelerated tests and
  real driving behave identically), Settings → Display 3-way control (`ALL CORNERS` / `FOCUS ONLY` / `OFF`, default
  `all` — naturally quiet when no focus or opportunity exists for the layout). After each lap, projects the driven lap
  through each cued corner against the reference and reports improvement in the debrief (`#debriefCues` in `showDebrief`).
- **Spoken lap/run delta vs chosen reference (`51-coach-live.js`, `11`, `12`)**: when a non-default reference is chosen
  in `40-ghost.js`, spoken lap/run call-outs compare against and name it (`"Lap 36.1. plus 0.3 on Sam"` / `"minus … on
  my best"` / `"level with …"`), keeping default session-best phrasing unchanged otherwise.
- **Stage (point-to-point) live delta + ghost (`09`, `11`, `12`, `13`, `31`, `40`)**: distance-matched live delta,
  predicted run time, split deltas, and ghost car on the map now run on stage layouts across both fw v1 (phone-timed
  `stageT0`) and fw v2/v3 (logger-timed `st.a`), shown on DRIVE (`dsGap` + mini map ghost) and the `AUTOCROSS` drive
  page (`RUN CLOCK · DELTA · BEST`, falling back cleanly to `SPEED` / `LAT G` on run 1 with no reference).
- **Small fixes**: (a) `applyTheme` (`01`) and `setUnits` (`15`) now call `optDraw()` so the optimal-lap card updates
  on theme/unit switches; (b) `camDrawLoop` (`16`) passes real rotated longitudinal g (`liveLonG(st)` in `11`) instead
  of hardcoded `ax:0`; (c) RTL1 `G` records in `onTelemetry` (`04`) keep `hd` across pre-roll, buffering, and `pmOn`.
- **Tests (`tests/app/coachlive.mjs`)**: per-corner cue timing/distance, 1/corner/lap, ≥2 s speech cooldown, all/focus/
  off/empty-default modes, debrief `#debriefCues`, spoken reference delta vs default, stage live delta (fw 1 & fw 3,
  max err 0.000 s vs synthetic truth, pred err ≤0.037 s, ghost car ≤0.03 m off), and all three small fixes; 393×852 Sun
  + Night screenshots (`docs/overhaul/coachlive/`) visually inspected. All 37/37 app suites + 4/4 backend suites pass.
- Not done / left open: field-test real-time voice cues over car stereo/earbuds in a live outing; stage live delta on
  fw 1 phone-GPS-only mode without a saved reference run still waits for Run 2 (or a picked ghost).

**DONE 2026-11-29 — video on Session View cursor + fast WebCodecs H.264 MP4 export (branch videosv)**
- **In-page MP4 demuxer & fast-start H.264 MP4 muxer (`55-mp4-codec.js`)**: zero-dependency ISO BMFF reader (`mp4ReadTracks`,
  `mp4ReadSampleBytes` via coalesced `File.slice` so multi-GB GoPro clips stay out of RAM; handles `avc1`/`hvc1`/`vp09`/`av01`,
  `ctts`, `elst`, `tkhd` rotation, `co64`, plus `mp4a` AAC audio pass-through) and fast-start writer (`mp4CreateMuxer`:
  `ftyp` + `moov` + `mdat`, AVCC & Annex-B safe framing, `stco`/`co64`) plus `mp4Inspect` box-walk validator.
- **Video docked in Session View on ONE cursor (`56-video-session.js`, `css/zz-videosv.css`)**: collapsible `#svVideoPanel`
  docked above `#replayMap` with live telemetry HUD canvas, Pit-board scrubber (`#svVidScrub`), speed toggle (`0.5×`/`1×`/`2×`),
  inline sync drawer (`49-gpmf.js` auto-sync, manual nudges, manual-offset protection), and one unified cursor (`svCursorSetTime`)
  locking video ↔ hero map/replay ↔ Compare (`20`) ↔ N-lap Overlay (`42`) ↔ Lap Channels (`50`). Tapping a Verdict opportunity
  (`28`), Compare corner chip, or corner-table row seeks the video to that corner; picking a lap jumps to its start; playing the
  video drives the map and chart cursors. Persists clip metadata (`s.videoClip`: name/size + saved offset) across reloads
  (`"Re-open GX010123.MP4 to watch"`), storing a `FileSystemFileHandle` in IndexedDB (`racelogger-video`, auto-sandboxed by
  `00-sandbox.js`) when File System Access API exists and degrading gracefully to `<input type="file">` on Chrome Android.
- **Fast MP4 export, rich HUD, trim & 9:16 social crop (`57-video-export.js`)**: WebCodecs (`VideoDecoder` → offscreen canvas
  with immediate `VideoFrame.close()` to avoid hardware surface-pool stalls → `VideoEncoder` H.264 → `mp4CreateMuxer` + AAC
  pass-through) producing fast-start `.mp4` faster than real time (benchmarked on this PC: 1280×720 30 fps at **8.9–10.1×**,
  404×720 9:16 social drag run at **14.7–16.3×**, 1920×1080 30 fps at **5.6–6.0×** realtime); automatic fallback to trimmed
  `MediaRecorder` when WebCodecs or MP4 decode is unavailable. Trim to best lap, any lap, a drag/performance run, full clip, or
  custom range; 9:16 vertical crop with horizontal pan slider; Pit-board HUD with real longitudinal g (recorded IMU `ax` or GPS
  `dv/dt` fallback — never 0; `camDrawLoop` in `16` keeps `master`'s `liveLonG(st)`), speed, lap timer, distance-aligned delta
  to reference, mini track map (with ghost ref dot), and live drag-run timeslip numbers. Session-view performance rows also gain
  `TIMESLIP` (PNG) and `DRAG VIDEO` actions. Existing `#videoView` (`16`/`49`) preserved and upgraded.
- **Tests (`tests/app/videosv.mjs`)**: builds a playable H.264 MP4 with a muxed GPMF GPS5 track in-browser, verifies auto-sync
  (0.0 ms err), map/Compare/Overlay/Lap-Channels scrub → video seek (0.0 ms err, ≤1 frame), Verdict opportunity tap, lap pick,
  video playback advancing map & chart cursors, `liveLongG` + recorded & GPS-derived longitudinal g HUD, trim ranges, 16:9 &
  9:16 drag-run WebCodecs MP4 box-walk + `<video>` decode check, `MediaRecorder` fallback, and reload `"Re-open"` state with
  both FSA handle and `<input type="file">` fallback. 393×852 Sun + Night screenshots (`docs/overhaul/videosv/`) visually
  inspected and polished. All 38/38 app suites + 4/4 backend suites pass after merging `master` (`coachlive`).
- Not done / left open: field-test with real GoPro HERO9–13 MP4s (incl. HEVC 4K/60 and AAC audio pass-through) on physical
  Android Chrome; audio pass-through is MP4 AAC only (non-AAC / `.webm` inputs fall back to MediaRecorder or video-only MP4);
  custom math channels are not yet selectable widgets inside the video HUD.

**DONE 2026-11-29 — full backup & restore + OBD-II engine channels (branch backup)**
- **Full backup & restore (`60-backup.js`, `css/zz-backup.css`)**: Settings → Data & storage → FULL BACKUP & RESTORE. One
  `.rlbackup.gz` = gzip (CompressionStream) NDJSON: header line, `core` line (db minus `_` scratch fields, settings incl. math
  channels / car mass / drive pages / OBD limits, the `rl_perf` `rl_ghost` group/weather/checkpoint localStorage extras), then
  one line per IndexedDB record (hires, trails, samples, .BIN as base64 parts, obd, hilive; long strings split at 1.5 M chars),
  then a `manifest` line (app build, counts, sizes, SHA-256 of every line before it — pure-JS incremental SHA, works offline
  and on file://). Export streams record by record; the share/download path folds the compressed bytes into a Blob every 4 MB
  (`backupCreateBlob`); with File System Access it streams straight into a picked folder/file. Restore = pass 1
  `backupInspect` (verifies gzip + checksum, builds the backup-vs-phone table, nothing written) then pass 2 `backupRestore`:
  MERGE by default (layouts matched by `layoutUid` else id+name, ids remapped on collision; venue PBs keep the faster; math
  channels by id/key; same session id → the sheet blocks until KEEP BOTH (copy under `<id>_bkN`, its sample keys remapped) /
  KEEP NEWEST / KEEP PHONE), or REPLACE after typing REPLACE. Refuses during an active day. .BIN keys keep their type
  (`num` flag) — the 27 orphan sweep compares with `===`. Reminder in the Sessions banner (`backupReminderHtml`): never
  backed up, or last backup >14 days and a newer day exists; LATER snoozes 7 days.
- **OBD-II (`61-obd.js`, `css/zz-obd.css`)**: overrides 16's `connectObd`/`obdCmd`/`obdData` (later file wins). ELM327 BLE,
  prompt-driven round-robin of 010C 0111 0105 010F 0104 010B 010D — the next PID goes out as soon as `>` arrives (≈33
  readings/s against a 20 ms mock; the old timer did 2/s); a PID answering NO DATA 3× is skipped for 20 cycles. Readings carry
  the logger clock (`obdClockNote` in 11 = min-latency phone↔logger offset; demo uses `st.ms`); with no day running the last
  180 s are kept (`obdPreBuf`) and handed to an auto-started day for its pre-roll stretch. Stored per session in the new
  IndexedDB store `obd` (RL_IDB_VER 5; `s.hasObd/obdN/obdPids`), never in the logger's .BIN; `ensureHiRes` also loads it.
  `obdAttachToPts` interpolates onto session/analysis/export points by logger ms (≤3 s gaps, 1.5 s edges) — wired into 05
  (session view + ANA_STEPS) and 27 `dataSource`. Channels `rpm th clt iat load map boost obd_spd` (group "obd", picker
  section "Engine (OBD-II)") work everywhere 50 channels do, incl. math. Drive pages: ENGINE preset (RPM / COOLANT /
  BOOST, also THROTTLE), coolant amber within 5 °C of the settable limit, red over it; shift light = full-screen 2.5 Hz flash
  at a set RPM (150 rpm hysteresis, steady under reduced-motion). OBD sheet: connect/disconnect, live values + readings/s,
  coolant limit, shift RPM, test flash, boost zero (baro). No dongle → tiles "-- / NO OBD", channels "not recorded".
  `startSession`/`endSessionNow` are wrapped in 61 rather than edited, to keep 04 clear for the rtl3 branch.
- **Tests**: `tests/app/backup.mjs` — demo day + 12 synthetic sessions with every payload kind round-trip REPLACE →
  bit-identical (SHA of each IDB value, rl_* key, db, settings; again after reload; same lap times); MERGE asks (API + sheet);
  KEEP BOTH/KEEP PHONE; REPLACE typed confirm; truncated / flipped byte / edited / not-gzip / empty / wrong-gzip rejected in
  plain words with the phone unchanged; reminder. Memory: 205 MB archive (BK_MB to change) exported in 12 s and restored in
  12 s with JS heap growth ≤ 19 MB / 14 MB (CDP samples, limit 64 MB). `tests/app/obd.mjs` — parser formulas, mock ELM327
  rate/round-robin/back-off/split notifications/disconnect, a demo day with OBD (RPM vs GPS speed median error 14 rpm, OBD speed
  0.5 km/h, 100 % of export rows), reload after END and mid-day, math channel, picker, tiles/limits/shift light, no-dongle day. 40/40 app suites pass.
- Not done / left open: not tried with a real ELM327 dongle or a phone (real dongles answer in 40–120 ms → expect ~8–20
  readings/s spread over 7 PIDs); a day in progress checkpoints its OBD stream every 30 s (`obdCheckpoint`), so a
  mid-day reload loses at most the last 30 s; KEEP NEWEST leaves the replaced session's old lap-sample keys orphaned in IndexedDB (harmless, not swept); restore
  of video clips restores only the reference (name/offset), never the MP4 itself.

**DONE 2026-11-29 — PRELOADED TRACK DATABASE (OpenStreetMap; branch trackdb)** — closes the matrix row
"Preloaded global track database" (RaceChrono / Harry's / AiM).
- **Generator `trackdb-gen/`** (plain node, no deps): `build.mjs` asks the Overpass API for bbox boxes
  (`highway=raceway` ways, `leisure=track` + motor/kart/rallycross/autocross/drag, `leisure=sports_centre` motor areas for
  names, `type=circuit` relations), caches every raw response (`--cache=` / `TRACKDB_CACHE`), one request at a time,
  pauses, retries, splits a box that fails in four. `lib.mjs` (pure): clusters ways by shared nodes (+ endpoints < 6 m,
  + a loose pit lane < 150 m away), drops pit/gravel bits from a paved circuit, contracts the graph and takes the
  LONGEST SIMPLE CYCLE (loop) or longest path (stage: drag strips, hill climbs); a circuit relation is used as the exact
  layout (Prince George 3.9 km incl. its public-road part). Name: relation > surrounding motorsport area > way names
  (not "Turn 3"/"Pit straight"); duplicates in one place get "(kart track)"/"(2)". Private test/proving/jeep tracks,
  RC-car/motocross/bicycle tracks left out. S/F suggestion: a tagged start/finish node (`sf:"osm"`) → beside the pit
  lane (`pit`) → middle of the longest straight (`straight`); the polyline STARTS at it. Direction known only from
  `oneway` (`d:1`). Country = `is_in` on the start point (batched, cached). Output `dashboard/trackdb/index.json`
  (tile list + name index `[name, cc, la, lo, kind, len, id]`) + one JSON per 5°×5° tile (polyline 1e-5°, DP 1 m).
  Run: `TRACKDB_CACHE=… node trackdb-gen/build.mjs --region=za,europe,us,au,world`; `--offline` rebuilds from the cache.
- **App `47-trackdb.js`** (+ `css/tdb-trackdb.css`, one hook line in 07's layout card, sw.js): on a fix (logger or
  phone GPS; `autoPickTrack` wrapper + 5 s tick) within 700 m of a known circuit's line with NO layout of the driver's
  own there (OSM one, or any own start line < 400 m from it) → LIVE card "Killarney Raceway (OSM) — use this track?".
  USE = `importTrackBundle` (centreline = outline/reference line, S/F line 24 m — kart 14 m — no `dir` unless OSM says),
  `track.osm={id, sf:"suggested", sfSrc, sf0, …}`, venue named after the circuit, `pendingVenue=false`, `pickLayout`
  (mid-day: re-timed from the recording), then a sheet: LOOKS RIGHT / CHECK-MOVE IT ON THE MAP. Moving the line in the
  editor = "moved". `tdbRefine`: the first real lap becomes the reference line (outline reversed if driven the other
  way). NOT NOW remembered (`settings.tdbNo`). MAP drawer: "Circuit database" — TRACKS NEAR ME (50 km) + search by
  name/country over index.json; layout card chip "S/F SUGGESTED — CHECK IT" + attribution. Tiles + index kept in
  IndexedDB `rl-trackdb` (cache first, refetched when the index is newer); the tile for where you are is fetched while
  there's signal; failed fetches back off 2 min; nothing runs in the self-test sandbox. sw.js: `/trackdb/` network
  first into its own cache `rl-trackdb` that version bumps don't delete. `_headers`: `/trackdb/*` no-cache.
  "© OpenStreetMap contributors · ODbL" (link) on the offer, sheet, drawer section and OSM layout cards.
- Tests: `tests/app/trackdb.mjs` (mocked tile = the demo loop; 9 laps exact vs truth), `tests/backend/trackdb.test.mjs`
  (generator on `trackdb-gen/fixtures/capetown-overpass.json`). offline.mjs ignores the `rl-trackdb` cache.
- Not done / next: alternative layouts per venue (only the longest loop; club/national configs are separate cycles
  the generator could emit), rallycross courses inside paved circuits (gravel dropped), S/F from timing-line imagery,
  multi-tile search results only from index.json, the rest of the world's tiles (see coverage below).
Deploy: upload `dashboard/index.html`, `dashboard/sw.js`, `dashboard/_headers`, `dashboard/trackdb/` — or push the repo.

**DONE 2026-11-29 — RTL3 compact log: ~3x the recording time per flash (branch `rtl3`, fw 3 build 9)**
- **Format** (`docs/log_format.md` "RTL3"): the RTL2 `H`/`I` records stored losslessly in CRC-16-checked `K` blocks — a
  full `H` keyframe every 2 s (50 fixes; parked: every 10 s), then each record as adaptive-Rice-coded integer residuals:
  iTOW/ms from the last step, velocity by linear extrapolation, position/altitude by integrating the Doppler velocity over
  dt, speed = isqrt(vn²+ve²), heading = integer atan of the velocity, IMU vs the previous sample. Decodes to the exact RTL2
  bytes. Self-synchronising (any block decodes alone; a flipped byte loses one block; a torn tail the last; readers skip
  to the next good block instead of reading junk records out of a damaged one). IMU rows before the first fix stay plain
  `I` records.
- **Size** (synthetic 25 Hz GPS + 25 Hz IMU): smooth ~500 B/s (70 min / 2 MiB), typical ~530 B/s (65 min), noisy
  ~590 B/s (60 min), rough gravel ~620 B/s (56 min) vs RTL2 1700 B/s (20.6 min); parked ~20 B/s vs 51. IMU noise is
  ~60% of what's left. **Not yet measured on a real in-car log** — re-encode the first real RTL2 file with
  `python analysis/rtl3.py LOG.BIN out.BIN` to see the real ratio.
- **Firmware** (`rtl3.h`, `RaceLoggerXiao.ino`): `Rtl3Enc` builds a block in RAM (~1.7 KB), written in one write +
  flush per block; flash-full rotation writes the block into the new file (`logWrite`). Backfill (`bfNext`) decodes
  blocks with `Rtl3Dec` and sends plain RTL2 records, so the phone protocol is unchanged; a pending record/line is kept
  between passes instead of seeking back. Status JSON adds `"lf":3`. `-DRL_RTL3=0` = the old RTL2 writer. Flash
  208,020 B (+7.3 KB vs 200,708), RAM 55,376 B (+4.1 KB). The codec helpers are `noinline` — inlined they cost +40 KB.
- **Readers**: `analysis/rtl3.py` (reference encoder/decoder; `bin2csv.py`, `racetel.load_any`,
  `generate_synthetic.py --rtl3`), `dashboard/src/js/58-rtl3.js` inside `parseRtl`; "min free" uses 560 B/s on `lf:3`.
- **Tests**: `tests/firmware/rtl3_test.cpp` (in `run.sh`: round trip, wraps/heading ≥ 360/random records, damage,
  mid-file start, size ≥ 2.8x), `tests/firmware/backfill_test.cpp` (the sketch's own logGpsRec/logImuRec/stopLog/
  logWrite + startBackfill/pumpBackfill against an in-memory flash + capturing BLE UART in `stub_mem/`: exact records,
  damaged block, clogged radio, from-ms, summary, backfill while recording, flash-full rotation — RTL3 and the
  `-DRL_RTL3=0` build), `test_bin2csv.py --rtl3` (C encoder's file
  = Python encoder's bytes; CSV identical to RTL2; racetel laps), `tests/app/rtl3.mjs` (Python-written fixture + live
  Python round trip decode identically in the page).
- Open: not flashed or field-tested on a logger (the desk harness stubs the radio/flash timing); compression measured on
  synthetic data only; an app older than this can't read RTL3 file copies (ship app + firmware together);
  `dashboard/firmware/` release binaries not rebuilt (release.sh not run).

**DONE 2026-11-29 — PUBLIC PER-CAR BOARDS + VERIFIED DRAG BOARD (branch boards)** — closes gap #11 "public global
per-car drag & circuit leaderboards" (Dragy, Harry's, Catalyst Vault).
- **Backend `dashboard/netlify/functions/boards.mjs`** (`/api/boards`, Blobs store "boards"; imports `hashTok`/`ipBucket`
  from leaderboard.mjs, `rid`/`same` from session.mjs). `POST /api/boards/lap {board, name, car, time, lapM, trackLen?,
  cc?, sid?, token}` · `POST /api/boards/drag {metric, name, car, time, trap?, timeC?, rollout, slope, q, verified:true,
  cc?, token}` → `{ok, improved, month, pid}` · `GET /api/boards/lap/:board` / `/drag/:metric` with `cls`, `make`, `model`,
  `period=month|all`, (drag) `cc` · `DELETE /api/boards {token, pid?}` (one entry or all of this phone's).
  board = `osm-<w|r|n><id>` (layout from the track database — everyone on that circuit shares it) or `lid-<layoutUid>`.
  One blob per (board, phone, car) `lap/<board>/<hash16>-<make-model>` / `drag/<metric>/<CC|XX>/…`, holding the
  all-time best + this calendar month's best (`mon.ym`); `own/<hash16>` lists a phone's keys for delete-all.
  Token only as the salted hash; GET strips it and `mon`. Entries get a public random `pid` (the phone keeps it).
- **Validation/plausibility**: strict char sets (name like lb.mjs; car `[letters digits space . ' + / _ -]` ≤ 32; class
  stock|modified|race; drive fwd|rwd|awd; kW 1–2500; cc `[A-Z]{2}`). Laps 5 s–1 h, 3–70 m/s average over lapM; OSM
  boards need trackLen and lapM within ±30 % of it; once a board has ≥ 3 entries lapM must be within ±30 % of the board
  median. Drag: `verified:true` AND the facts must pass the app's PM_VERIFY (rate ≥ 23.5, gap ≤ 0.2, sats ≥ 6 if
  given, sAcc ≤ 0.5, ha ≤ 2.5 if given, |slope| ≤ 2 %); time ≥ Δv/(2 g) (1.5 g for 100–200) or √(2d/2 g); distance
  runs need a trap within 0.95–2.2× the average speed; timeC within 1.5·g·|slope|/a_avg + 1 % of time.
- **Abuse limits** (`BD_LIMITS`): JSON only (415), 4 kB body read-capped (413), 60 posts/h per address (IPv6 /64) and
  20/h per phone (both on POST and DELETE), 2000 entries per board, 3 cars per phone per board, 200 entries per phone.
  Rate records live in the shared "ratelimit" store (`bd/ip/…`, `bd/tk/…`) so sweep.mjs cleans them.
- **App `62-boards.js`** (+ `css/zz-boards.css`; one hook line each in 15 settings, 07 layout card + session actions,
  39 run card / session perf rows / perf screen): Car profile sheet (`settings.car`, `settings.boardName` nickname,
  `settings.country` guessed once from navigator.language). Public boards sheet: LAP BOARDS (layout from the Tracks
  card PUBLIC BOARD or the session's PUBLIC LAP BOARD — then SUBMIT THIS SESSION'S BEST) / DRAG BOARD (0–100, 0–60 mph,
  100–200, ⅛, ¼); filters ALL CARS / MY CLASS / MY CAR · THIS MONTH / ALL TIME · (drag) ALL COUNTRIES / mine.
  Submitting always goes through a preview table + "exactly what is sent (raw)" JSON; SEND is the only thing that
  posts. Lap trace only if "Share the lap trace" is ticked (then /api/session first, like SHARE LINK, its id as sid);
  drag runs never send position. POST TO DRAG BOARD appears only on VERIFIED runs with a board metric; each result can
  be unticked. Network failure → queue `rl_boards_q` (sent on `online`, on opening the boards, 4 s after load, SEND
  NOW); 429 stays queued; 4xx dropped with the server's reason shown. `rl_boards_mine` = sent pids → MY ENTRIES with
  DELETE / DELETE ALL (asks first).
- Tests: `tests/backend/boards.test.mjs` (75 checks), `tests/app/boards.mjs` (42 checks, real handler behind a mocked
  fetch, no network; screenshots 393×852 Sun + Night in `docs/overhaul/boards/`, gitignored). All 42 app suites +
  6 backend suites pass.
- Not done / next: no server-side trace audit of drag runs (Dragy-style raw-trace review) — the board is plausibility +
  facts consistency, not proof; GET reads up to 2000 blobs per board per request (fine now, needs a summary blob if a
  board gets big); "all countries" drag lists every country's prefix; names aren't unique on public boards (car +
  country shown beside them); make/model are free text (no catalogue — "VW" vs "Volkswagen" are two cars).
Deploy: `dashboard/netlify/functions/boards.mjs` + `dashboard/index.html` + `dashboard/sw.js` (or push the repo). No new
env vars (uses RL_TOKEN_SALT like the others).

**DONE 2026-11-29 — session view data restored (branch `sessdata`)**
Josh: "simplify" meant the UI, never the data. Every number the pre-overhaul session view showed is reachable again
(inventory + "how the leaders do it": `docs/overhaul/session-data-inventory.md`; 53 old items: 33 kept, 7 one tap
deep, 13 restored, none missing).
- **`63-sessdata.js`** (+ `css/zz-sessdata.css`) wraps, at load: `runAnalysis` (captures the session's projected
  points, OBD attached; runs for free drives too, whose analysis stops at "no start line"), `scrubReplay` (one
  cursor), `renderReplayBar` (HUD always on + legends + source line), `renderSvRuns` (column sets), `renderAnalysis`,
  `clearReplayView`. Nothing else is reworked; the verdict / map / best lap stay on top.
- Playback readout: the old TIME / SPEED / DELTA / STATE HUD always shown (it had been hidden unless a live-timed run
  was scoped, i.e. never for logger laps), + `#sdHud`: LAT G, LONG G worded/coloured BRAKE / ACCEL, COMB G, LAP n +
  lap time (or STRETCH n), distance, clock, OBD. DELTA works on the full run (`lapElapsedAt` vs the best lap).
- Laps table column sets TIMES · SPEED · G · ALL (still the ONE table, DOM-decorated after `renderSvRuns`).
- `#sdBox` after `#svRuns`: jump row (STATS / GRAPH / COMPARE / STRETCHES), Session stats (summary line, coach
  consistency, venue PB, 12 📍 tiles), Graph vs time/distance (channel registry, zoom, drag = cursor), Stretches between
  stops (≥10 s below 1.5 m/s; per-stretch stats + `computeAccel` pull, MAP scopes the replay, compare two stretches).
- Long g without an IMU x axis: from GPS speed over ±0.5 s (`sdLongG`), marked `*` / "from GPS speed".
- Small fix in 07 `setupReplay`: the FULL RUN rate label no longer stacks "~10 Hz · ~10 Hz" on every return.
- Tests: `tests/app/sessdata.mjs` (runs the old app from git 42f39f1 on the same demo day and compares HUD, laps,
  summary, consistency, accel bests, G-G visibility; then free drive and stage day). `SHOTS=1` writes 393×852 sun +
  night shots to `docs/overhaul/sessdata-shots/`. `tests/app/_sessinv.mjs` = the inventory dumper. All 43 app suites
  + 6 backend suites pass.
- Open: no pinch-zoom on the graph (buttons only); stretch compare is speed vs distance + numbers (no time-gap trace);
  free-drive compare to *another day's* drive isn't there (laps compare across days already works).
Deploy: `dashboard/index.html` + `dashboard/sw.js`.
- **Addendum (same day) — Josh's real drives.** His drive to breakfast (exported session files, no gates, 0 laps)
  opened as "Track 1, 0 laps". Now any session with no laps / runs / ◦ laps is dressed as a FREE DRIVE whatever its
  track field says (`sdFreeDriveDress`: title "Free drive · date · km · duration", a result line instead of "no
  start/finish line", the empty laps table and lap-board buttons hidden; stats / stretches / graph / readout stay).
  **`64-sd-imu.js`**: his logger sat ~51° off flat (−0.72 g "braking" parked; g vs GPS correlation ~0.2). Before the
  view analyses a recording, each g axis is checked against GPS (forward = Δspeed, sideways = speed × turn rate):
  > 0.25 g parked or correlation < 0.5 → replaced by the GPS figure in the view's own point copies (stored data
  untouched; the replay gets corrected copies too). Stats / readout / graph mark it `*` and say why + RE-LEVEL.
  Fixtures: `tests/app/fixture-freedrive-hires.json` (first 8 min, every 4th full-rate row, 466 kB) and
  `fixture-freedrive-trail.json` (trail only, 181 kB), imported through OPEN A SHARED SESSION FILE in `sessdata.mjs`.
  Not mine (branch `refine`): the 30-minute silent free-drive deletion (`22-day-model.js` abandonDay), the "Track 1"
  placeholder. A lapped session with a bad g-sensor also gets GPS g in G-G / channels (same copies) — intended.

**DONE 2026-11-29 — WHOLE-APP REFINEMENTS + THE FIRST REAL DRIVE'S BUGS (branch `refine`; B1/B2/B3 merged from `refine-b1/b2/b3`)**
Source: `docs/overhaul/whole-app-review-2026-11-29.md` (§3 top 20, §4 broken list) + the owner's drive of 2026-11-29
(two exports, scratch `phone-dl/`).
- **Free drives kept (review #1, #5)** `73-free-drive.js` (+ `css/fd-freedrive.css`): an auto day with nothing found in
  30 min is no longer deleted (22 `abandonDay` is no longer called): it becomes `s.kind="drive"`, keeps recording,
  closes itself after 10 min parked (logger clock). At END any day with no laps / held laps / confirmed-fits-ask runs is
  a drive (`driveClassify`); drives skip venue memory, PB, debrief and group posts and get a "Drive saved — 18 min ·
  12 km · top 90 km/h" note. Sessions: type chips ALL · LAPS · RUNS · DRAG · DRIVES (only kinds that exist; hidden
  when there's one kind) + month headers when the list spans months; drive cards "Free drive · … · top N km/h" with
  MAKE A TRACK FROM THIS (RaceChrono's create-afterwards): CIRCUIT or POINT-TO-POINT, tap the line on an SVG of the
  drive, the gate goes across the heading there, the layout is created and the drive re-timed (`svLayoutAccept`).
  Older 0-lap days under the placeholder read as "Free drive" too (`isDriveSession`).
- **No phantom "Track 1" (review #3, §4 #1)**: `isBlankTrack(t)` (no lines, outline, ref, osm, import) is the "no track"
  slot; `realLayouts()` hides it in the picker, `venueGroups` (MAP list) and boards ("No track yet — pick one from the
  circuit list, or drive a run"); new days under it get `trackName:""`, file `racelog_drive_…json`.
- **Far gates**: `farGateGuard` at a day's first good fix: lines > 5 km away → a saved layout near here
  (`arrivalLayout`) or the blank slot (`pendingVenue`), and the strip says "You're 29 km from X's lines, so this day
  isn't timed on them…". Once per day (`s.farChk`).
- **Lost full-rate data — root cause**: the logger streams `#T` only for records it WRITES (`logGpsRec`/`logImuRec`
  return when `!recording`) but sends its 10 Hz status regardless. Trip 2 (15:50→15:56 UTC) had a gapless 10 Hz trail
  and zero `#T` — not even in the 2.5 min pre-roll — so the logger was connected but not recording from before
  15:48. Nothing on the phone looked at `st.r` during a day, backfill was only asked on reconnect / screen wake, and
  the file claimed `hires: "logger full-rate GPS/IMU"` with an empty array. Likeliest trigger: a .BIN pull after trip
  1's END ("stop" → firmware `autoLogOk=false`) whose "start" never came (`resumeRecAfterXfer` lives only in memory —
  a failed/abandoned transfer or a reload loses it); also possible: a USB host mounting the drive. No status log
  survived to prove which. Fix `74-hires-guard.js`: during a day, `!st.r` (not a user stop, no transfer/copy/DFU) →
  "start" + "hires 1" every 10 s (logger clock) + one plain strip line; 4th try → "is it plugged into a computer or a
  car USB port that opens its drive?"; recording but no records 5 s → "hires 1", backfill once they're back;
  `s.noRecS`, `s.hiCov` at END (from END's own copy — no re-read), `hiresCompletenessText(s)` said at END; the session
  file says `hires: "none: …"` when it has none. Demo logger now behaves like the firmware (no `#T`/log while stopped).
- **Logger clock (fw 3 build 10, NOT flashed)**: `firmware-xiao/RaceLoggerXiao/wallclock.h` + sketch: `time
  <unixMs>[,<tzMin>]` (taken only while the GPS hasn't given the date; replies `#TIME ok` / `#TIME gps` / `#ERR time`),
  NAV-PVT date/time (`GpsFix.year…dateOk`, validDate+validTime) replaces it, `FsDateTime::setCallback` stamps LOG files
  in the phone's local time (was a fixed 2019-01-01), the open log is re-stamped when the date arrives, status `"ut"`
  0/1/2. File NAMES stay LOGnnnn.BIN (the ring + phone rely on them). Phone `75-logger-clock.js`: once per connection
  when `fb>=10 && ut===0`. Flash 210,212 B (+2.2 KB), RAM 55,404 B. Desk: `tests/firmware/wallclock_test.cpp`,
  backfill_test wall-clock block, stub SdFat time API. `dashboard/firmware/` release binaries not rebuilt.
- **Guard detail**: a hole in the STATUS too (screen off, link drop) is left to the wake/reconnect backfill;
  only a stream that stops while status keeps coming is the guard's; nothing while a backfill is running.
- **§4 #10** header chip refreshes at once on a track change (`refreshTrackSel` → `updateStrip`).
- Session-view hooks (for `.wt/sessdata`): `freeDriveActionsHtml(s)`, `driveStats(s)`, `driveSummaryText(s)`,
  `isDriveSession(s)`, `hiresCompletenessText(s)`.
- Tests: `tests/app/freedrive.mjs` (fresh install, road drive kept/closed/listed, MAKE A TRACK → 12 laps, far gates,
  guard, coverage text, honest file, clock fb 10 / fb 9, chip refresh).
- **B1 (`refine-b1`, files 64–66, `css/zz-refine-b1.css`, `tests/app/refine-b1.mjs`)**: layout picker opens with FIND A
  CIRCUIT (n nearby) → search + TRACKS NEAR ME (AiM nearest list); checklist "Your track" line + FIND A CIRCUIT; MAP
  draws the selected layout solid white 3 px on a dark casing (others dashed); first launch: CONNECT TO LOGGER is the
  slab until a source is live ("start timing without a source" link keeps START); pip "LOGGER — NOT CHECKED", tap to
  check (`ls`); GROUP tab PUBLIC BOARDS row; Settings → Data: FULL BACKUP is the one backup, "▸ TRACKS — SHARE ·
  IMPORT · GPX" holds a REAL tracks-only export + the old whole-db JSON under an honest label; backup reminder after
  3 un-backed-up days or 7 days.
- **B2 (`refine-b2`, files 67–69, `css/zz-refine-b2.css`, `tests/app/refine-b2.mjs`)**: debrief = 2×3 grid BEST ·
  ACHIEVABLE · TOP SPEED · MAX G · LAPS/RUNS · CONSISTENCY + top opportunity (fallback `debriefGainHtml` from the
  achievable lap); LAP drive page header "LAP n" + running lap clock; REFERENCE row between runs; stage wording ("run");
  "12 LAPS TODAY" no longer truncated; perf rows one-line discipline (badge row below); Performance screen: discipline
  chips 0–100 · 100–200 · ¼ MILE · CUSTOM, MY BEST across all days, settings behind ⚙, tree chips OFF/SPORTSMAN/PRO;
  recording-timed runs cached in localStorage `rl_perfrec` (not in the blob, not in FULL BACKUP — re-timeable);
  `rlToast/rlNote/rlConfirm/rlPrompt` replace native dialogs in 09/07/16 (134 → 95 left in src/js, rest outside the
  brief).
- **B3 (`refine-b3`, files 70–72, `tests/app/snotes.mjs`, `tests/app/tilecache.mjs`, `docs/overhaul/offline-maps-terms.md`)**:
  session notes + conditions (`s.note`, `s.surface`, `s.car` snapshot, `s.wx` weather at start via Open-Meteo, filled
  later when offline) into CSV `#` headers / VBO comments / GPX desc / JSON; `racetel.py` reads CSV with
  `comment="#"`; one video entry `openSessionVideo(s)` (docked strip / MP4 sheet), MP4 copy fixed; offline maps: Esri
  ("not intended to export tiles for offline") and OSM forbid prefetch, so ONLY a cache of tiles actually viewed
  (`rl-tiles`, ≤ 1500, served while fresh by max-age = 1 day) + trackdb tiles for searched circuits.
- Session-view hooks to wire (`.wt/sessdata`): `freeDriveActionsHtml(s)`, `driveStats(s)`, `isDriveSession(s)`,
  `hiresCompletenessText(s)` (73/74); `sessionNotesCardHtml(s)` + `openSessionNotes(id)` (70; `sessionConditionsStart`
  wraps startSession for now); 07:138 VIDEO OVERLAY → `openSessionVideo`.
- Not done / open: review #20 (native shell); remaining native dialogs outside 07/09/16; fw build 10 not flashed and
  release files not rebuilt (`release.sh`); the root cause of trip 2's lost data is inferred (no status log survived);
  MAKE A TRACK places the line on an SVG (fine-tune on the MAP editor); no "download venue for offline" (terms).

**DEPLOY NOTE 2026-11-29 —** deploy the site with `cd dashboard && node build.mjs --min` (esbuild-minified, 1.1 MB vs 1.7 MB): the full app + backend suite passed on the minified build on 2026-11-29. The repo `corgon67/racetelemetry` is public, so the site should serve minified output (the agreed code-protection answer); keep the live firmware at the last build that has been flashed and checked on a real logger.

**DONE 2026-11-29 — battery, X/Y scatter, opportunity clips (branch `extras`; verdict items 6, 9, 10)**
- **Battery (fw 3 build 11, NOT flashed, no release files made)**: `firmware-xiao/RaceLoggerXiao/battery.h` (pure maths,
  pins and sources in its header comment) + `battRead`/`battPoll` in the .ino. Seeed core 1.1.13 variant
  `Seeed_XIAO_nRF52840_Sense`: PIN_VBAT D32 = P0.31 (1 MΩ/510 kΩ divider), VBAT_ENABLE D14 = P0.14 (LOW = divider on),
  D23 = P0.17 = BQ25100 ~CHG, VBUS from NRF_POWER->USBREGSTATUS. P0.14 is held LOW for good, not pulsed: HIGH leaves
  P0.31 at ~3.6 V on a full cell (Seeed wiki battery_charging_considerations warns it can burn the pin); LOW costs ~2.8 µA.
  8 ADC reads every 2 s, mean of the last 8 samples (~16 s). Status gets `"vb"`, `"bp"` (only for a plausible cell),
  `"usb"`, `"chg"`. Status only, not in the .BIN (a new record type means three decoders). Desk test
  `tests/firmware/battery_test.cpp` (run.sh step 4c); real compile 211,432 B flash (26 %), 55,468 B RAM (build 10: 210,220 B).
  App `80-battery.js` (+ `css/zz-battery.css`, one hook line in 24-demo-days for the demo cell): pill chip (glyph + %,
  ⚡ charging, USB), Connection-centre Battery row (V, %, source, running on it N min, about N left from the measured
  drain), low (≤20 %) / nearly flat (≤10 %) warning in plain words on the paddock screen and on the drive pages, never
  while driving. Test `tests/app/battery.mjs`.
- **X/Y plot** `81-xyplot.js` (+ `css/zz-xyplot.css`): card under the session graph (63): any registry channel against
  any (recorded, OBD, derived, math) via chSample / chOpenPicker; ALL LAPS / BEST / SESSION (free drive: WHOLE DRIVE,
  coloured by stretch); presets GRIP BY SPEED, G-G, GEARS / THROTTLE → G when OBD has them; tap/drag = sdJump (map,
  replay, readout), ring follows ▶ PLAY. Test `tests/app/xyplot.mjs`.
- **Opportunity clips** `82-oppclips.js` (+ `css/zz-oppclips.css`): with a synced video, ▶ CLIP on each verdict
  opportunity; window = the verdict's corner (w0 → x1 on the reference lap, alignLapToRef onto each lap, ±1 s); BOTH AT
  ONCE (stacked) / ONE THEN THE OTHER; EXPORT opens the existing exporter (57) with THIS CORNER as the trim. A lap the
  video doesn't cover says so. `tests/app/videosv.mjs` part 7 (`_videosv-opc.mjs`). The renderVerdict wrapper keeps the
  original's toString (refine-b2 reads it).
- Open: one MP4 with both laps (side by side or back to back) needs compositing two ranges in the exporter — not done,
  each lap exports on its own; battery % is a resting-voltage curve (no load compensation); no field test of the ADC
  (no board flashed); build 11 release files not made (flash/ship decision for the orchestrator).
All app suites (51 incl. offline) + 6 backend + firmware desk tests pass.

**DONE 2026-11-30 — TRACK DATABASE QUALITY: kinds, alternate layouts, curated Texas (branch `trackq`)**
- **Kind / surface** (`trackdb-gen/lib.mjs` `classify`): evidence strongest first — sport tags of the LAYOUT'S OWN ways (a kart
  way inside a circuit's grounds no longer makes the circuit "kart"; the venue area's sport only when the line says nothing),
  the line's own surface tags (length-weighted; then the area's surface; then "dirt"/"clay" in the name), names, then shape:
  `turnBalance` (share of turning the "wrong" way; < 0.06, or < 0.15 with a speedway/oval name → **oval**) and straightness
  (an open 300–2000 m line with end-to-end/length > 0.97 → **drag**, unless hill climb / rally / autocross). New kind `oval`,
  new field `s` ('p' paved / 'd' dirt). "Motorplex" in a way name no longer forces a loop to be a drag strip (it dropped McAllen).
  **1,661 of 7,986 tracks changed kind** (circuit→oval 990, dirt→oval 307, circuit→drag 144, circuit→kart 146, kart→circuit 25,
  circuit→dirt 34, other 15); Texas 31 changed (e.g. Houston Raceway Park / San Antonio Raceway / Little River → drag,
  Heart O' Texas / San Antonio Speedway / Abilene → oval, Dallas Karting Complex → kart, Eagles Canyon dirt → circuit).
- **Alternate layouts** (`alternates`): the longest loop is the main layout; every other raceway chain joining it at both ends
  gives up to two more layouts (swap it for either arc it bypasses), kept when ≥ 30 % of the main, ≠ main by > 80 m, oneway-
  consistent, not the same length AND place as one already kept; ≤ 5 per venue (3 for karts); none for nameless clusters.
  Named from the chord's way name unless it's the venue's own name ("Killarney Race Track"), else "2.2 km layout"; two of
  one name get a compass hint ("Club Circuit (west)"). id `<main id>-<chord way id>`, `alt:1`. Circuit relations are one
  layout each (COTA GP + COTA Short Track relations). Every track carries `v` (venue key: the sports_centre area, else the
  main id; same-name clusters < 5 km apart are joined) and `vn` (venue name) / `ln` (layout name). index.json `v:2`,
  rows gain `[7]` = venue key (0 = own id). **3,119 alternates; 1,371 venues with > 1 layout.** Real hits: COTA GP/Short,
  MotorSport Ranch full/East/West, Driveway L1/L2/L3, Road Atlanta Club + Short, Thunderhill East/West; also noise (infield
  service loops) — the app folds generated ones away and only ever offers one that fits what's driven.
- **S/F**: tags ranked (start-finish / start_finish 3 > finish 2 > start/timing 1); point-to-point lines always start at
  their end (`end`), tags no longer move them. Curated S/F → `sf:"curated"` + `sc` 'confirmed'|'approx'.
- **`trackdb-gen/curated.json`** (`applyCurated`, run in build.mjs after the countries): per venue → tracks by OSM id or
  near+name; venue name, kind/surface, per-layout name (by id, or nearest length within a tolerance, kart flag), direction
  (cw/ccw: polyline turned, `d:1`) and S/F (loop rotated to it). Texas, with sources in the file:
  COTA (GP 5.513 km CCW, S/F = OSM start-finish node, F1 guide — confirmed; Short course 2.4 mi NASCAR — S/F shared,
  inferred; COTA Karting), MSR Houston (full 2.38 mi, karting 0.75 mi + 0.375 mi half loop; S/F approx by pit), Harris Hill
  (1.82 mi CW; approx), Driveway Austin (closed to the public 2021, now Grand Prix Club; L1/L2/L3 CCW), Eagles Canyon
  (OSM's surface=dirt overridden — asphalt per Wikipedia; Italian Canyon S/F = OSM start-finish node, confirmed), G2
  (paved, ~3 mi; S/F not published), MotorSport Ranch (3.1 / East 1.7 / West 1.3 mi), Lone Star Kartpark, Dallas Karting
  Complex. No public source gives S/F coordinates except COTA (+ OSM tags); the rest are marked approx. San Antonio Karting
  Complex isn't in OSM (no geometry invented).
- **build.mjs**: countries reused from the previous build by OSM id (`--prev=DIR`, default = --out; the per-batch lookup
  cache would otherwise miss everything after the list changes), alternates take their main's, else the nearest circuit's
  within 30 km. `node trackdb-gen/stats.mjs [dir] [--json]` = counts per kind / region (Texas by polygon) / S/F source.
  Rebuild: `TRACKDB_CACHE=… node trackdb-gen/build.mjs --offline` (2 min; 3.8 MB tiles + 0.7 MB index, was 2.4 + 0.34).
- **Counts** (main tracks before → after; nothing dropped — every old id is still there):
  | region | circuit | oval | dirt | kart | drag | street | total | + alt layouts |
  |---|---|---|---|---|---|---|---|---|
  | Texas | 63 → 42 | 0 → 19 | 10 → 2 | 12 → 14 | 8 → 16 | 1 → 1 | 94 → 94 | 28 |
  | US (rest) | 764 → 345 | 0 → 514 | 261 → 84 | 224 → 227 | 80 → 159 | 59 → 59 | 1388 → 1388 | 451 |
  | Europe | 1664 → 1444 | 0 → 215 | 534 → 509 | 936 → 1037 | 7 → 17 | 50 → 84 | 3191 → 3306 | 1463 |
  | ZA | 33 → 28 | 0 → 6 | 2 → 0 | 6 → 5 | 0 → 2 | 1 → 1 | 42 → 42 | 10 |
  | other | 2077 → 1456 | 0 → 544 | 422 → 351 | 665 → 683 | 37 → 86 | 70 → 36 | 3271 → 3156 | 1167 |
  | ALL | 4601 → 3315 | 0 → 1298 | 1229 → 946 | 1843 → 1966 | 132 → 280 | 181 → 181 | 7986 → 7986 | 3119 |
  (Europe/other moved 115 tracks between them: their unknown country `??` is now filled from the nearest circuit.)
- **App (`47-trackdb.js`, small hooks in `64-find-circuit.js`, `css/tdb-trackdb.css`)**: lists group a venue's layouts
  (`tdbRows`: venue name + "N layouts · km away", main first, named next, generated "X km layout"s folded under "N MORE
  LAYOUTS (FROM THE MAP'S SHAPE)"); "(n nearby)" counts places; TRACKS NEAR ME loads every tile within its 50 km (Austin
  now finds Harris Hill in the next tile); kind words "paved oval", "dirt oval"; the offer takes the venue's main layout
  and says "N layouts here: drive another and you'll be asked to switch"; **`tdbLayoutCheck`** (every 15 s in a day on a
  database layout): a timed lap → `compareLines` + `clearlyBetter` (25-layouts) against each layout of the venue; no lap
  (the layout driven doesn't cross this one's S/F) → how much of each layout's line the last ~3 laps of trail covered
  (best ≥ 0.9 and ≥ current + 0.1). Offer "Driving Club? … SWITCH LAYOUT / KEEP …" → `tdbSwitch` = tdbAccept (imports,
  pickLayout re-times the day). `tdbRefine` no longer refines from a lap that doesn't fit the layout's own line.
  Curated S/F wording: "placed from the circuit's published map" / "beside the pit lane … no published position".
- **Tests**: `tests/backend/trackdb.test.mjs` +22 (oval/road course by turn balance, dirt oval, drag by straightness, hill
  climb isn't drag, circuit + kart in one grounds = one venue, line surface, dirt name; ring + chord → main + 2 alternates
  named "(west)/(east)", unique ids, none for nameless; start-finish beats finish; curated names/venue/S/F rotation/cw;
  real Texas fixture `trackdb-gen/fixtures/texas-overpass.json` (166 KB, ODbL): COTA 3 layouts one venue + confirmed S/F,
  MSR ≥ 4 layouts incl. karting, Eagles 3 paved, MotorSport Ranch names, Driveway L1–L3). `tests/app/trackdb.mjs` + a
  two-layout venue: grouped in near/search, offer = main + "2 layouts", driving the club loop → "Driving Club?", SWITCH,
  no second question, 9 laps vs truth exact. `refine-b1.mjs` counts places, not USE buttons. All 50 app suites (offline
  alone) + 6 backend suites pass. Screenshots 393×852 Sun/Night of the Austin finder, MSR search, COTA offer + S/F sheet:
  scratch `trackq/shots/`.
- Not done / open: S/F positions for MSR / Harris Hill / G2 / MotorSport Ranch / Driveway need a look at satellite imagery
  or the clubs' timing loop (no public text gives them); generated alternates include infield service loops (only offered
  on a fit, folded in lists); multi-chord layouts (two shortcuts at once) aren't generated; no network fetch was made — new
  countries for ~350 starts came from the nearest circuit; Texas "Unnamed raceway" proving grounds (Uvalde, Pecos, San
  Angelo) are still listed (unnamed, kept per "don't drop"); oval detection may call a few smooth road courses ovals
  (tb < 0.06), e.g. some NZ unnamed loops ~900 m (likely trotting tracks mapped as raceway).
Deploy: `dashboard/index.html`, `dashboard/sw.js`, `dashboard/trackdb/` (or push the repo).

**DONE 2026-11-29 — POLISH: the first ten minutes + finish feel (branch `polish`)**
Goal: feel as finished as RaceBox / Dragy / RaceChrono / Catalyst for a brand-new user. Before/after contact sheets
(headless, sun + night, 393×852 and 360×740): scratch `polish/contact/pairs/*.png` (pairs), `polish/contact/*.png`
(whole tours), tour + audit script `polish/tour.mjs` (flags clipped text, < 44 px buttons, sideways scroll per screen).
- **Native dialogs gone** (review #16): all 92 remaining `alert/confirm/prompt` in src/js → `rlNote/rlConfirm/rlPrompt/
  rlToast` (67), in plain words; destructive confirms say the verb (DELETE, REMOVE, ERASE + REPAIR…). Made async:
  `startSession` (only awaits in the "nothing connected" case — with a source it still starts synchronously),
  `setDriverName`, `groupEnsureDriver`, track/gate/layout delete-rename helpers, data-drop helpers. Tests answer the
  in-app dialog via `lib.mjs autoDialog/dialogLog`; `tests/app/dialogs.mjs` asserts 0 native calls + end-to-end paths.
- **Welcome** `77-polish-onboard.js` (+ `css/zzz-polish.css`): one screen on a fresh install (no source, no sessions, not
  seen): power → connect → drive, CONNECT MY LOGGER / TRY A DEMO DAY / NO LOGGER (phone GPS) / Look around first.
  Once only (`settings.plWelcomed`); closes itself when a source goes live. Chrome's install offer
  (`beforeinstallprompt`) shows as INSTALL ON THIS PHONE on the welcome and an INSTALL line in Getting started.
- **Empty states that say what to do next**: Sessions (what happens + GO TO DRIVE / TRY A DEMO DAY / OPEN A SHARED
  SESSION; no longer names START TIMING NOW, which isn't the button before a source); MAP with no track ("No track
  yet" card + FIND A CIRCUIT); FIND A CIRCUIT with no position (why + USE MY LOCATION).
- **CONNECT shows it's working**: the band reads CONNECTING… while the device list / link is in flight.
- **Small phones (≤ 380 px)**: paddock LAST lap time no longer cut ("0:40.0"), the reference chip wraps instead of
  hiding its time, STATS/GRAPH/COMPARE/STRETCHES 2×2, data pips wrap, laps COLUMNS label on its own line, perf chips
  one line. Dialog: a 140 ms fade/rise (none with reduced motion). TIMESLIP / DRAG VIDEO buttons 44 px.
- **Units / formats**: GPS accuracy (status, link sheet, perf verify), optimal-lap piece distances and the full-screen
  note follow mph/ft; g always 2 decimals with its unit (map peak pins, coach "Peak cornering", hard-brake thresholds,
  MAX BRAKING / MAX ACCEL tiles say "g" also when from GPS speed).
- Tests: `tests/app/polish.mjs` (welcome, install, connect state, empty states, 360 px fits, imperial). All 52 app
  suites (batches of ≤ 11; `offline` alone) + 6 backend suites pass.
- **Kept, needs Josh's call**: lap times stay **m:ss.00** (hundredths). The brief asked for m:ss.000 (RaceChrono /
  RaceBox show thousandths), but 29-format.js deliberately rounds to hundredths so one lap never reads two ways, and
  10–25 Hz GPS timing is good to about ±0.01–0.02 s, so a third digit would be false precision. Official-time maths
  keeps 3 dp. Switching is one function (`lapClock`/`lapSecs`) plus test strings.
- Not done / open: no welcome on iPhone beyond the Bluefy line (76 handles CONNECT); the welcome isn't re-openable
  (the FIELD GUIDE covers the same ground); real BLE pairing, the real Android permission prompts and a real install
  were not exercised (headless only).

**Glossary — one word for one thing (use these in UI text)**
| Word | Means | Not |
|---|---|---|
| **logger** | the box in the car (RaceLogger-xxxx) | device, unit (ok in Connection Centre), tracker |
| **recording** | what the logger writes to its memory (.BIN), always on once powered | log (ok for files: "logger files") |
| **day** | the live outing on the DRIVE page, from drive-off to HOLD TO END ("DAY ENDED", "REVIEW THE DAY") | outing, stint, heat |
| **session** | a day once saved, as listed in SESSIONS and opened in the session view | — (a day and its session are the same thing, live vs saved) |
| **drive** | a day with no laps or runs (free drive, `s.kind="drive"`); also the DRIVE tab | trip |
| **lap** | loop layouts: start/finish line to the same line | — |
| **run** | stage layouts: start line → finish line; at a loop, one go out of the pits (the run card); in PERFORMANCE one 0–100 / ¼ mile attempt | heat, pass |
| **track** / **venue** | the place (Killarney); **layout** = one set of lines there (loop / point-to-point) | course (ok in "is this the course?") |
| **start/finish line**, **start line**, **finish line**, **split line** | the timing lines | gate (code only), S/F (map pins only) |
| **best** | today's / this session's quickest; **PB** = your quickest ever on that layout | record |
| **delta** | time vs the reference, "+0.26" slower, "−0.26" faster | gap (ok in compare) |
| **reference** | the lap the live delta chases ("REFERENCE vs session best") | ghost (code only) |
| **theoretical best** | best split-line sectors added up (RaceBox's term) | — |
| **optimal** / **achievable** | best mini-sectors added up / the quickest drivable chain of them (41-optlap) | ideal, potential |
| units | km/h · m · km or mph · ft · mi from Settings; g with 2 decimals ("1.52 g"); lap times m:ss.00; deltas ±s.ss; clock times in the phone's 12/24 h | kph, G, gs |

**DONE 2026-11-30 — best possible lap video (branch `optvid`; Catalyst's composite optimal lap)**
- `dashboard/src/js/83-optvid.js` (+ `css/zz-optvid.css`). With a synced session video (56), the optimal-lap card (41)
  gets ▶ BEST POSSIBLE LAP VIDEO for the view it shows (ACHIEVABLE or OPTIMAL). Pieces = 41's mini-sectors,
  consecutive ones of the same lap merged; each piece's time range comes from 41's own timing (alignLapToRef +
  valAtRefD at the bounds; first piece from the lap's line, last to it), video time = data time − svVid.offset. The
  pieces add up to the achievable time exactly.
- Hard cuts, not crossfades: a crossfade overlaps pieces and the clock would stop adding up to the lap. Each frame
  carries 57's HUD with the composite clock and Δ to the best lap at the same distance, plus a "★ BEST POSSIBLE LAP ·
  FROM LAP n" bar under the lap timer showing the pieces and the current one.
- Export: `vxRunExport({ranges:[…]})` → `vxRunExportMulti` (a separate path in 83; 57 untouched, single-range calls go
  straight to 57's code — the test checks the bytes match the 48b18ac build). One encoder, one muxer; each range is
  decoded from its preceding keyframe, frames kept by centre inside [start, end), re-timed on a constant frame clock
  (each piece = its own length within a frame); the pieces' audio appended in order. 16:9 and 9:16. No MediaRecorder
  fallback for the stitched video: without WebCodecs the sheet says so.
- Pieces outside the video are named on the card and in the sheet ("Not in the video: lap 2 (0 m–24 m)…"), the
  button says "(7 of 8 pieces)" and the rest still stitch.
- Test `tests/app/optvid.mjs`: a frame-stamped synthetic clip (12 luma stripes = source frame number), so every output
  frame is checked: order, cuts exactly at the hand-overs, duration = Σ pieces within a frame each, 9:16, the sheet
  export, single-range bytes vs the previous build, missing pieces. Shots in `docs/overhaul/optvid-shots/` (ignored).
- Open: no crossfade option; preview seeks at each hand-over (a short stall on a phone); not tried on a real GoPro file.
All app suites (55 incl. offline) + 6 backend pass.

**DONE 2026-11-30 — quality-of-life pass (branch `qol`)**
`dashboard/src/js/85-recent-tracks.js`, `86-qol.js`, `css/zz-qol.css` (layout only, no restyle). Hooks only: openLayoutPicker,
lpOpenFinder, pickLayout, deleteSession / deleteAttempt / mtDeleteLayout, renderHistoryList, openSessionViewNow, closeAna,
openExportSheet, dataExport. Session-view layout (05/63) untouched.
- Track picker ("Choose a track"): ★ PINNED (settings.pinLayouts) → RECENT (5 most recently driven or picked, any venue) →
  NEARBY (FIND A CIRCUIT row + your layouts within 50 km of a live fix, with the distance) → ALL YOUR LAYOUTS (filter box).
  Each row: line thumbnail, layout · venue, last visit, best (venue memory PB), ☆ pin (76 px). Picking a layout stamps
  lastUsed. FIND A CIRCUIT: search box, then pinned + "Your recent tracks", then the circuit list (search stays on top,
  as RaceChrono / RaceBox do).
- UNDO for 10 s after deleting a session (stored full-rate copy, trail, lap samples, OBD read first, written back), a
  lap, or a layout. The confirm stays (polish decision + dialogs.mjs).
- Sessions: a search box (track, venue, date, driver) on top of 73's ALL · LAPS · RUNS · DRAG · DRIVES chips.
- Dialogs: Enter = OK, Escape = cancel; Escape also closes a sheet, then the session view.
- After a reload, Drive shows CONTINUE WHERE YOU LEFT OFF for the session view you had open (2 h).
- EXPORT / SHARE: COPY LAP TIMES (plain text, best + deltas); long press a laps-table row copies it; the last export
  format moves to the top, marked LAST USED.
- Test `tests/app/qol.mjs`; shots `docs/overhaul/qol-shots/` (ignored).
- `tilecache.mjs` "cap: 1506 tiles kept (max 1500)" failed on master 06398f5 too: the test read the cache 400 ms after the
  store, before sw.js's trim (list ~1,500 keys, delete the oldest) had finished on a busy machine. It now polls up to 5 s.
All app suites (57 incl. offline) + 6 backend pass.

**DONE 2026-11-30 — DESKTOP ANALYSIS LAYOUT (branch `desktop`)**
The owner analyses sessions on his PC (desktop Chrome → Sessions → OPEN A SHARED SESSION FILE). At 1440×900 the session view
was the phone column stretched. Now, like RaceChrono's PC viewer / AiM RS3 / Catalyst desktop:
- **`84-desktop.js` + `css/zzzz-desktop.css`**: with the session view open at ≥ 1100 px (`body.dk`), the scroller becomes
  `#dkLeft` (map filling the height, scrubber, PLAY bar, readout boxes, docked video) | `#dkDiv` | `#dkRight` = `#dkCharts`
  (graph over time/distance with 118 px strips instead of 78, X/Y plot, lap channels) / `#dkHDiv` / tab strip OVERVIEW · LAPS ·
  STATS · COMPARE · ANALYSIS · MORE over the content column. Nothing is copied: the left items and the content column are
  moved as whole containers, the three chart cards are re-homed after each re-render (`sdRenderBox` wrapper drops the pane's
  stale copy), and tabs only add `.dk-off` to cards (`data-dkt` from `dkTabOf`; anything unnamed → MORE; tabs with nothing
  in them are hidden). Below 1100 px / on close everything goes back in the phone order (`dkRemove`), and `desktop.mjs` checks
  the 393×852 layout is identical after a round trip. `sdGo` opens the card's tab first. Divider positions remembered
  (`settings.dkL`, `settings.dkT`). The map re-fits after the layout change.
- **Keyboard (session view, any width)**: space play/pause, ←/→ 0.1 s, shift+←/→ 1 s, [ ] previous/next lap start (stretch
  starts on a free drive), + / − graph zoom. Not while typing or with a dialog / sheet up.
- **Graph with a mouse**: wheel zooms around the pointer, drag pans when zoomed (a click still sets the cursor; at 1× a drag
  scrubs as on the phone), hover moves the ONE cursor (map car, readout, video) — 63's recentre-on-cursor is held off while
  zooming / panning.
- **Drop a file** anywhere: "Drop to open" overlay; .json → `importSession`, .BIN → `analyzeFile`, else a plain note.
- **Rest of the app at ≥ 1100 px**: tabs in a centred 860 px column (MAP stays full width, its drawer already a side panel),
  sheets centred 800 px, nav buttons centred.
- One hook in 63 `sdGraphDraw`: strip height `RH` from `dkGraphRow()` (78 on the phone, unchanged).
- Tests: `tests/app/desktop.mjs` (panels, tabs + every card reachable, one cursor + hover, keyboard, wheel / pan, divider,
  1920×1080, phone round trip, centred column, drag-and-drop .json + a wrong file). All app suites (offline alone) + backend pass.
- Screens (headless): scratch `desktop/shots/{before,after}/`, pairs in `desktop/contact/pairs/`.
- Not done / open: wheel/pan/hover only on the main graph (the compare / overlay / channel charts keep their own drag-scrub);
  the video docked under the map was not checked with a real clip (no clip headless; videosv suite passes); the X/Y plot has
  no hover readout; a .rlbackup dropped on the page is not routed to restore.

**DONE 2026-11-30 (b) — SESSION VIEW = MAP-FIRST, CUSTOMISABLE PANELS (branch `desktop`; replaces the fixed tab layout above)**
Josh, after the mockups: "the map should be the most prominent thing … I don't like the graph … being up by default … I'm
missing the drag back and forth … thumbnails … the whole thing should have ultimate customizability" and "no settings up all
the time … why not put useful information there?"
- **`85-workspace.js` + `css/zzzz-desktop.css`**: the session view (every width) is a list of PANELS; each existing card is
  moved (never copied) into its panel's frame and re-homed after re-renders (`wsPlace`; `sdRenderBox` wrapper drops stale
  twins; anything the app inserts next to a moved card goes back to the content column). Built-ins (`WS_BUILTIN`): map (+
  scrubber, PLAY bar, splits line, data pips), readout, splits at the cursor (own), verdict, laps, stretches, summary,
  video, optimal, compare, overlay, histogram, channels, X/Y, classic whole-session graph, performance runs, more (the
  rest of the column: sector analysis, coach, accel, G-G, export / share / delete). A switched-off panel keeps its card in
  the page (hidden). Panels with nothing in them fold away outside edit mode (lap tools on a session with no laps).
- **Default ("MAP" preset)**: desktop ≥ 1100 px = 12-col grid: map 8 cols × full height with the scrubber under it;
  beside it readout, splits at the cursor, verdict, laps (current lap highlighted, `tr.ws-cur`), stretches; summary etc.
  below. Phone = one column: map 62 vh, scrubber, readout, splits, verdict, laps … **No graph by default.**
- **Normal mode shows no settings.** `⚙ LAYOUT` in the header: desktop → edit mode (bar: presets MAP · DATA · VIDEO ·
  COACH, + ADD PANEL (hidden panels + NEW GRAPH), RESET, DONE; per panel: drag the title bar to move, ◀ ▶, − + width, ✕
  hide, corner drag to resize); phone → "Customise this view" sheet (presets, ON/OFF, ▲ ▼, + ADD A GRAPH, RESET, DONE).
  A graph's settings open only from its ⋯ (or SETTINGS in edit mode).
- **Graph panels** (`cfg.kind="graph"`): any channel of `chAll()` incl. math (`chOpenPicker`), TIME / DISTANCE, WHOLE
  SESSION / BEST / LAST / ALL / CHOOSE LAPS, STACKED / OVERLAID, colour per channel; own canvas renderer, cursor line +
  values, point/drag = the ONE cursor (along the cursor's lap on lap graphs), wheel zoom, mouse-drag pan when zoomed,
  +/− keys zoom them all.
- Layouts saved per device and width: `settings.wsLayout.{desk,phone}` = `{v:1, preset, panels:[{id,on,w,h,cfg}]}`.
  A preset / RESET keeps the driver's own graphs (switched off).
- **Splits at the cursor**: lap n, time into it, Δ vs best, and each corner (from `verdictCache.out`) this lap vs the
  session's best through it, current corner highlighted; on a drive: stretch n of N, time / distance into it, speed now
  and top. Cursor hook: `sdOnScrub` → `wsOnCursor` (splits, highlighted lap / stretch row, graph cursors).
- **Thumbnails**: Sessions cards (the layout's outline for a lapped session, else the drive's own route, decimated to
  ≤60 pts and kept as `s.thumb`; trails in IndexedDB are read one at a time in the background), the layout picker and
  MAP list rows (outline), circuit-database rows (`tdbRow`, the OSM line).
- `84-desktop.js` now only: keyboard (unchanged keys), classic graph mouse, file drop. 63 hook unchanged (`dkGraphRow`).
- Tests: `desktop.mjs` rewritten (42 checks: phone + 1440 + 1920 defaults, Customise sheet, edit mode, add/hide/move/
  resize, graph settings and drawing, presets, RESET keeps own graph, reload keeps both layouts, one cursor + splits +
  highlighted lap, keyboard, wheel/pan, thumbnails, drop, a drive's fold-away). `sessdata`, `xyplot`, `channels` switch
  the graph / X-Y / channel panels on first (they're added panels now); `coach` checks verdict-before-laps in page order;
  `polish` checks every shown panel fits 360 px (the jump row is replaced by panels).
- **Needs Josh's OK**: with the route thumbnail a phone Sessions card is ~157 px (was ≤130, review4 F13); F13 now allows
  165 px when a thumbnail is present (pips still one row, "loop" once). Alternative: thumbnails on desktop only.
- Open: X/Y / compare / overlay / channel cards keep their own interactions (no wheel zoom); panel heights on the phone
  are natural (graphs: SHORTER / TALLER in their settings); no drag-to-reorder on the phone (▲ ▼ instead).

**DONE 2026-11-30 — THE NEW VISUAL DESIGN, "Paddock" (branch `design`; spec docs/overhaul/design/direction.md incl. Revision 3)**
Owner's choices applied: delta = colour FIELD in Sun / tinted in Night, green faster, amber slower, neutral within ±0.05 s,
purple for 2 s on a new best; throttle BLUE; drive page = LAST | BEST side by side + S1 S2 S3; numerals Roboto Condensed
(`sans-serif-condensed`, no download) tabular; Night = graphite #0E1114.
- **Tokens, one source**: `docs/overhaul/design/tokens.mjs` (now committed with the docs, check.mjs, mockups, compare
  images). `dashboard/build.mjs` imports it and generates `--t-*` CSS custom properties (Sun on `:root`, Night on
  `body.night`), `RL_TOKENS` for canvases, and the same block into `guide.html` (between `/*@TOKENS*/` markers, Night on
  `html.night`, following the app's saved theme). The app's older colour names (`--bg --fg --card --ink --pb --faster …`) are
  mapped onto the tokens in `styles.css` — declared on `:root,body` so they resolve against Night's values.
- **Frames out**: every `2px/3px solid var(--ink|--fg|--border)` (incl. `#000` fallbacks) → a hairline `var(--t-line)`;
  `css/zzzzz-paddock.css` (loaded last) turns cards/buttons/sheets/dialogs/nav/strip/pips into tone surfaces (bg → surface1 →
  surface2), quiet 12 px labels (the only caps besides small button labels), Roboto Condensed tabular numerals,
  destructive = brake on its tint, the END band a quiet brake tint (still press-and-hold), GROUP/connection state tinted.
- **Drive page** (`86-design.js`, ids `dz*` — `ds*` belong to 31-drive-status): `dpValue` wrapper (±0.05 s dead band,
  FASTER/SLOWER word, "Δ TO BEST · m:ss.00" label, NEW BEST purple for the first 2 s of the lap after a new best — timed on
  the lap clock), centre bar (±1 s = full half), S1–S3 = the live delta latched at thirds of the reference lap, LAST | BEST
  side by side with a gap / "PB · this layout" chip. Night PB = purple numerals on graphite with a purple edge (purple on its
  own tint is 6.5:1, under AAA).
- **Canvases from the tokens**: `tk(name) / tkCat(i) / tkRamp(i) / tkA(hex,a)`; chart series = tokens `cat` (Okabe–Ito
  based) via `optPalette()` / `wsPal()` / 63 graph; compare draws the studied lap in chart 1 and the reference dashed in ink;
  map phases brake red / power BLUE, corner + coast neutral; G-G in info; the video HUD on the Night tokens; the timeslip
  on the Sun tokens. A real theme switch redraws graphs, X/Y, stretches compare, workspace graphs, the drive page and the
  replay map (keeping its view) — `saveSettings()` calls `applyTheme()`, so it only acts when the theme changed.
- **Session map**: satellite kept, desaturated, a light veil by day / darkened by night (tile-pane filter); a white line on
  a dark casing; DELTA (default) colours only where the studied lap gained (green) / lost (amber), SPEED (ramp, new), PHASE,
  G FORCE all kept; value chips on the three corners with the most time; 63's legends/source line kept.
- Tests: `tests/app/design.mjs` (tokens = tokens.mjs; key colours vs tokens both themes; delta states / sectors / LAP
  layout; no pure #000/#FFF text on pure #000/#FFF; AAA for glance numbers; canvases from tokens). Updated to the new look
  (behaviour kept): drive (delta label wording), channels + maptab (12 px design labels excepted from the 14 px floor),
  layouts + maptab + stage (no 2 px ink frames; graphite Night; END brake-on-tint). `check.mjs`: 0 failures both themes.
- Screens: scratch `design/shots/{before,after}/` (393, 360, 1440, 1920 × Sun/Night, cold + a demo day + the desktop
  workspace + the guide); pairs in `design/contact/pairs/`.
- Not done / open: the in-app "Colour the map by" sheet and the mockups' track-picker venue banners and Sessions
  type tags (DRIVE / LAPS on the thumbnail) are not built; some inline-styled cards in older files (perf-tree full-screen
  tree, OBD shift bar, video panels) keep their own dark styling; S1–S3 are thirds of the reference lap, not split lines;
  the screenshots are headless only.
- **Fix (review, 2026-12-01)**: the lap day's map opened plain white — DELTA only coloured a *scoped* lap. Now the whole
  session view studies one lap (the cursor's lap, else the latest): its corners (the verdict's windows) are coloured where
  it lost (amber) / gained (green) ≥ 0.05 s vs the best lap (the best lap itself: vs the best through each corner), with
  chips on its 3 biggest corners (stepping apart on a small map); it follows the cursor into another lap. The verdict
  is watched (not wrapped: refine-b2 reads `renderVerdict`'s own text). design.mjs checks the default colouring + chips
  and that SPEED / PHASE / G FORCE are reachable and draw (fails on 84bc68f). refine-b1's backup-reminder check fails on
  2026-12-01 on the previous build too (date-dependent); layouts/maptab name checks are intermittent on both builds.

**DONE 2026-12-01 — wsfix: layouts.mjs / maptab.mjs failures on master (branch `wsfix`)**
- Not the workspace merge: b8362a6 fails the same way. The suites called OpenStreetMap's live reverse geocoder (07
  townFor). With a town the venue is named after it and layouts keep their full names ("Kart FULL"); when Nominatim
  doesn't answer (it rate-limited us after a night of runs: HTTP 629) the venue falls back, by design, to the layouts'
  common prefix ("Kart" / "Lot") and the labels become "FULL" / "SHORT" — every "Lot FULL" / "Kart FULL" expectation
  then fails. `tests/app/lib.mjs` now answers the geocoder with one town ("Testville") in every suite;
  `GEO=live node <suite>.mjs` uses the real one.
- Two real app bugs the offline naming exposed, fixed:
  1. `63-sessdata.js` sdIsFree: a day timed on another layout earlier (layoutParts) or with runs held for "which
     layout?" was dressed as a FREE DRIVE — title "Free drive" and the current layout's laps section hidden (the "no
     SHORT section" in the report). It now counts the day's other parts and held runs; layouts.mjs checks it.
  2. `25-layouts.js` layoutPartsNote: the which-layout banner said "This looks like Lot FULL … 2 earlier runs on FULL";
     it now names the layout in full throughout.
- `tests/app/refine-b1.mjs`: the backup reminder's 3-day case used now−2 d / now−1 d / now−3 h, which is two calendar
  days between midnight and 2 am; it now uses three calendar days (the app counts days on purpose).
- Shots: `docs/overhaul/wsfix-shots/` (session view with both layouts, 393 + 1440, sun + night; ignored) and
  `docs/overhaul/maptab-shots/`. All 57 app suites (offline alone) + 6 backend pass.
- Waits on the condition, not fixed sleeps (layouts.mjs session-view checks, maptab.mjs peek / HALF / SELECT):
  `tests/app/lib.mjs` installWaits(p) → in the page `__until(cond)`, `__svOpen(id)` / `__svMark()` + `__svReady(id, n)`
  (THIS opening ran its layout check — svLayoutCheck counted — its staged analysis finished, a shown banner is laid out;
  the old 1.5 s sleep could read a banner left by an earlier opening of the same day) and `__drawerSettled({snap|not})`
  (snap reached, height steady 3 frames, map not animating). Both suites passed 3× each, twice, with 8 Chromes running
  at once (days + groupday, then review4 + groups alongside). No behaviour check changed.
- **design ← master af6cd04 (wsfix) merged 2026-12-01.** On the design build maptab's "fits the selected layout" read the map
  before the app's 220 ms fit after SELECT (the drawer settled first); the test now also waits for the fit itself
  (`__until(() => !followMe && !map._animatingZoom)`). Full suite (offline alone) + backend pass; check.mjs 0 failures.

**DONE 2026-12-01 — quality of life, round 2 (branch `qol2`)**
`dashboard/src/js/87-mapfit.js`, `88-qol2.js`, `css/zz-qol2.css` (design tokens only). Hooks, no rework.
- Map frames the TRACK (phone + desktop): lap / stage day → the layout's reference line (else the lap at the cursor,
  else the best lap); one lap scoped → that lap; free drive → the route. THE TRACK / WHOLE OUTING control top-left on
  the map (settings.mapFit). The draw's own whole-outing fit now runs unanimated (an animated zoom starts a frame later
  and undid the track fit).
- Inline rename: tap the session title (session view) or a layout's name on its MAP card; Enter / blur saves, Escape
  cancels. A session's name (s.title) shows via sessionNames on its card and in its view. The RENAME sheet stays.
- Pull to refresh: Sessions (list + logger `ls`) and the Group board (groupRefresh).
- Connection: pill CONNECTING… / RETRY IN n s; Connection centre "Reconnect" row: try count, next try, the last
  failure in plain words; after 10 tries "stopped the fast retries … still checking quietly every 6 s" + TRY AGAIN NOW.
  The retry loop itself is unchanged.
- Same as last time: END saves settings.lastSetup[venue] = {layout, units, drive pages}; at that venue with something
  different (no day running) Drive offers SAME AS LAST TIME (one tap) / NOT TODAY; the reference lap shown is 40-ghost's
  per-layout pick.
- Compare: lap B from another session is remembered per layout (settings.cmpRef) and restored when a session on that
  layout opens; picking a lap of this session forgets it.
- Test `tests/app/qol2.mjs`; shots `docs/overhaul/qol2-shots/` (393 + 360, sun + night, 1440 map; ignored).
All 58 app suites (offline alone) + 6 backend pass.
- Review fixes (same day): THE TRACK fit sizes the map first (invalidateSize), keeps the control's height clear in the
  top padding, and refits when the map's container resizes (rotation, BIG MAP, desktop panels) unless the driver has
  moved the map. Corner chips (86 rmStudy) pass through `mfDeclutter`: biggest |Δ| keeps its spot, the next ones are
  nudged by whole chip heights (with a leader line back to the corner), and a chip with no free spot is hidden,
  smallest first. qol2.mjs: every layout point projects inside the map minus padding and clear of the control (393,
  360, 852×393 landscape, 1440, after WHOLE OUTING → THE TRACK, cursor in another lap); no two chips intersect (393, 360).
  Note: the white lines leaving the right edge in the demo are the drive in / out of the paddock, not the layout.

**DONE 2026-12-01 — feature-survival audit + restores (branch `feataudit`)**
Prime rule (Josh): easy to use, never fewer features. Full inventory in `docs/overhaul/feature-survival-2026-12-01.md`
(94 rows: before 79 same · 8 harder · 2 downgraded · 5 missing; after 88 same · 3 one tap further kept for Josh's word ·
3 off by default by Josh's ask, now 1 tap). `dashboard/src/js/89-survival.js`, `css/zzzzzz-survival.css` (tokens).
- Driving screen: status line under the header "17 sats · Session · 4 runs" (amber NO FIX), like the old dash; new
  channels GPS SATS, RUNS TODAY, ACCEL / BRAKE (green/red), ALL SPLITS (SECTOR kept).
- DRIVE: Live readout open by default (fix-g2 had folded it; the driver's fold is still remembered); 🎥 VIDEO &
  CAMERAS one tap on the live map next to 📷 (was ⚙ → ADVANCED → VIDEO & CAMERAS).
- Session view (phone): jump row under the scrubber naming every panel; an off one reads "+ NAME" and switches on
  above More in one tap (graph, lap channels, X/Y stay off by default per Josh). Desktop shows the grid, row hidden.
- Sessions: ≈ CLOCK pip back on old-firmware cards; warning pips amber / red again (paddock restyle had greyed them).
- Kept, needs Josh: 🗑 delete lap and ⏱ official time in the lap ⋯ menu (1 tap); SHARE AS FILE / CSV / LINK grouped in
  EXPORT / SHARE (1 tap, more formats).
- Tests: `tests/app/survival.mjs` (142 strings + 26 checks; fails 10 on master = the restores). `_survey.mjs`
  (skipped by run-all) re-runs the before/after survey on any build.
All app suites (offline alone) + 6 backend pass; storage.mjs failed "no page errors" (reading 'length') 2 of 26 runs,
both in the first batch under load, not reproduced in 24 later runs; master 0 of 7. Stack not captured.

## Round: desktop space use (branch `density`, 2026-12-01)
Josh: "generally a poor use of space on the desktop app". `dashboard/src/js/85-workspace.js`, new
`css/zzzzzz-density.css` (design tokens only, desktop only — the phone layout is untouched).
- Content-sized panels: desk panels in WS_AUTO get h:"auto" — a ResizeObserver sets the grid row span from the
  panel's own height (wsAutoSpan), capped at the screen (--wsCap) with an inner scroll past it. Resizing a panel in
  edit mode gives it a fixed height again. Layouts are v2 now: an untouched v1 preset is rebuilt (the driver's own
  graphs kept, switched off); a v1 layout the driver arranged is kept as it is.
- Breakpoint tiers with column ZONES (explicit grid-column starts so each zone packs like a masonry column):
  under 1600 map 1–8 | info 9–12; 1600 and up map 1–7 (as big as the old 8-of-12 map, now full height) | zone W 8–10
  (tables, verdict) | zone N 11–12 (at the cursor, stats, runs, video, MORE). The readout spans W+N.
  wsBalance (after each wsApply, and again when late content changes a span; ≤6 passes) tries every split of the
  movable panels between W and N and keeps the one where the taller column is shortest.
- Readout: tiles 4 across, 8 across from 960 px (container query); numbers clamp(22px, 24cqw, 46px), STATE ≥18 px.
- One row under the map: PLAY 1× BIG MAP VIEW (+ mode chips) | data pips, scrubber above it.
- Order (MAP preset): readout, splits at the cursor, session stats, laps, stretches, verdict, runs, video, MORE; from
  2200 px the untouched preset shows the verdict above the laps (DOM order only; an arranged layout keeps its order).
- Stopped at the cursor: SPLITS names the previous stretch (time, distance) and when the next starts.
- Compact desktop rows in the lap/stretch/corner tables (30 px buttons; phone keeps 48 px), tighter stats tiles.
- Test `tests/app/density.mjs` (Josh's drive fixture + a demo lap day at 1440, 1920, 2560): no panel >25 % empty
  inside, readout numbers ≥22 px, no empty hole >120 px in the info columns, the columns end within 300 px of each
  other, stats + laps/stretches start on the first screen, map biggest with the scrubber, no graph, controls + pips on
  one row. desktop.mjs follows the new order (stats + laps on the 1440 first screen, verdict in that column) and the
  1600+ map (≥57 % of 1920 wide, full height).
- Not done: OBD / battery figures in the session info area (no session-view panel exists for them yet).
