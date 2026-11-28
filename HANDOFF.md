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

Deploy: upload `dashboard/index.html`, `dashboard/sw.js`, `dashboard/update.html`, `dashboard/guide.html`, `dashboard/guide/`, `dashboard/firmware/`, `dashboard/_headers`, `dashboard/netlify/functions/group.mjs`
(new; same Blobs setup as the others) — or push the repo; + reflash firmware for v3.
