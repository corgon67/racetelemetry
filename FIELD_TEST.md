# RaceLogger — Field Test Checklist

*One structured session validates everything built since the last track day.
Run top to bottom — later items depend on earlier ones. Note PASS/FAIL and,
for any failure, save the session and note the exact status-line numbers.
Time needed: ~30 min before driving + normal driving.*

**Before leaving home:** latest `index.html` deployed (check MENU footer works,
hard-refresh), latest firmware flashed, one protected 18650 charged (if using
battery box), phone charged, GoPro paired once if testing it.

---

## 00. New in the Nov 2026 overhaul — run these first

The app was rebuilt around four tabs (DRIVE · SESSIONS · TRACKS · GROUP) with a status
strip on top. Everything below is desk-tested only; this is its first real outing.

**Looks & driving screen**

| # | Check | Pass looks like |
|---|---|---|
| 00.1 | Open the app in full sun, phone at arm's length | Every word on DRIVE readable without shading the screen. Night theme switches after sunset (or ⚙ → Display) |
| 00.2 | Drive a run | Drive page takes over above ~30 km/h: delta / last / best readable in one glance (amber slower, green faster, purple PB) |
| 00.3 | Parked: long-press the drive page | Edit mode: pick 1–3 values per page, swipe between pages. Not possible while moving |
| 00.4 | END | Must be HELD ~1 s (ring fills). A tap does nothing |

**Connection (firmware v3 needed for .5–.6)**

| # | Check | Pass looks like |
|---|---|---|
| 00.5 | Tap the strip's connection word → BLINK | The logger's blue LED flashes for ~4 s |
| 00.6 | NAME THIS LOGGER → e.g. JOSH, power-cycle the logger | Chooser shows RaceLogger-JOSH; the strip shows JOSH |
| 00.7 | Walk away until it drops, walk back | Strip says RECONNECTING… (logger still recording), then LIVE by itself within ~10 s |

**Layouts at one venue**

| # | Check | Pass looks like |
|---|---|---|
| 00.8 | Two layouts at one venue (e.g. short + full autocross) | TRACKS shows one venue with both layouts nested |
| 00.9 | Short layout selected, drive the FULL course | No ~20 s "runs", no fake PB; the run card asks "This looks like FULL. Switch?" |
| 00.10 | Arrive at the venue next time | The layout you used last is selected (strip chip). Tap the chip → picker → switch in one tap |

**Where the data is**

| # | Check | Pass looks like |
|---|---|---|
| 00.11 | SESSIONS after a day with the phone locked for some runs | Top banner "N sessions only on the logger — COPY NOW"; pips on each card (LOGGER / PHONE 10 Hz or FULL / SHARED) |
| 00.12 | COPY NOW | Progress bar, then "Everything is on this phone ✓"; pips turn PHONE FULL. Nothing is erased from the logger |
| 00.13 | Session → EXPORT → VBO, open in RaceRender or Telemetry Overlay | Track draws in the right place (not mirrored east/west), speed matches |
| 00.14 | EXPORT → CSV / GPX | Open on a PC; GPX shows the track in any map viewer |

**Group day (the 7-unit test)**

| # | Check | Pass looks like |
|---|---|---|
| 00.15 | GROUP → CREATE (organiser) | Big QR + 6-letter code |
| 00.16 | Friends scan the QR / type the code (Android AND an iPhone) | Everyone joins; iPhone can view the board even with no logger |
| 00.17 | Organiser: SET COURSE FROM MY TRACK | Every phone gets the same lines and selects them |
| 00.18 | Drive | Board updates within ~30 s of each run: rank, best, gap ahead, gap to P1; your row pinned |
| 00.19 | Tap a friend's row | Their best lap vs yours: map, speed and gap traces |
| 00.20 | Phone with no signal in the paddock | Times queue and post when signal returns ("updated hh:mm" honest) |

**Coach**

| # | Check | Pass looks like |
|---|---|---|
| 00.21 | Open a session | Under the map: best, gap to PB, worst corner in seconds, one sentence; ≤3 opportunities, biggest first |
| 00.22 | Tap an opportunity | Map jumps to that corner. Does the advice match what you felt in the car? (note any that don't) |

## 0. New in the Oct 2026 build

| # | Check | Pass looks like |
|---|---|---|
| 0.1 | MENU → bottom line | `app build 2026-10-27b · day timeline` (+ `logger firmware v2` once reflashed) |
| 0.2 | Arrive, connect, touch nothing, drive the first run | Day starts by itself; top strip says ● RECORDING THE DAY; driving screen opens above ~30 km/h |
| 0.3 | Back in the pit, still for ~10 s | A card: "Run 1 — is this right?", time, loop/point-to-point, lap count, map with the line |
| 0.4 | Tap RIGHT (or slide/flip first if the guess is wrong) | "Track saved. N laps timed so far" — Today list shows them |
| 0.5 | First day only | "Screen off between runs?" question — answer YES |
| 0.6 | Next run, phone locked in the pocket the whole run | Unlock: pill RECONNECTING → LIVE, then "While you were away: N laps"; Today list has every lap |
| 0.7 | Rallycross: cross the line, overlap, exit to the pit | No 2-minute "lap" appears; first lap of the next heat ≈ launch to line |
| 0.8 | Autocross (v2 firmware): lock the phone for a whole run | The run is in the list on unlock (timed on the logger) |
| 0.9 | END THE DAY, then drive out over the line | Debrief shows; crossing the line does not restart timing for 20 min. A real run 3+ min after END is still found by the day finder; a road drive out is dropped by itself |
| 0.10 | Second visit to the same venue | First run is timed live, no card ("Recognised …" if the day began on the road) |
| 0.11 | After END, open the day in HISTORY | One time per lap — same best on the History card, debrief, Today list and session view; nothing says "provisional" or shows a second figure |
| 0.12 | Open an OLD day (from before this build) | Its laps now show the logger recording's times, one per lap, same best everywhere |

### 0A. Accuracy — the checks that matter most (autocross with published times)

The desk tests are simulations. These are the first checks against real timing.

| # | Check | Pass looks like |
|---|---|---|
| 0A.1 | Write down the official time of every run (results sheet / timing app) | — |
| 0A.2 | After the day: open it in HISTORY, tap ⏱ on ONE run, type its official time | "Start line moved N m to match the official …"; N is a few metres at most |
| 0A.3 | Compare every OTHER run to its official time | All within ±0.05 s. Send the list (ours vs official) — this is the number that tells us how good the timing really is |
| 0A.4 | Rallycross: compare laps to the transponder results if published | Same ±0.05 s; the first lap of a heat (standing start) is the one to watch |
| 0A.5 | Any lap marked "weak GPS" | Note where on the course it was (trees, stands) |
| 0A.6 | Logger mounted at an angle on purpose (e.g. 30° on the dash), one session | Corner g in the coach/g-g plot still reads ~1 g peaks, not split between braking and cornering |
| 0A.7 | Tap the status pill while connected (reflashed logger) | "Logger memory: about N min of driving left" — note N at the start and end of the day |
| 0A.8 | Today card after a few runs | Timeline strip: each run where you expect it; tap one → its laps and best |
| 0A.9 | Session view of a day with no splits → ADD SPLITS BETWEEN CORNERS | 2–3 lines on straights (check on the map); every lap gets S1–S3 that add up to the lap |

Report for any 0.x failure: SHARE AS FILE + what the card / list showed.

## 1. Bench, engine off (5 min)

| # | Check | Pass looks like |
|---|---|---|
| 1.1 | Power on logger, open app | Auto-connect within ~10 s, CONNECT row disappears |
| 1.2 | Status line | `link ~10/s` steady |
| 1.3 | GPS rate (open sky!) | `gps 20–25/s` within 2 min of fix. Parked at `10/s` = 25 Hz was NAKed (report it). `0–3/s` = regression, capture `ci` value |
| 1.4 | Connection interval | `ci` ≤ 50 ms. If ~100+ ms, note phone model — Android refused the fast interval |
| 1.5 | Accuracy | `±3 m` or better with clear sky |

## 2. Session mechanics (10 min, can be a slow lap of the paddock)

| # | Check | Pass looks like |
|---|---|---|
| 2.1 | START SESSION → banner | ARMED → TIMING on first start-line crossing at speed |
| 2.2 | Live map marker | Smooth ~25 Hz movement, no 1 s hops |
| 2.3 | Screen off 60 s mid-session, wake | "recovering missed data… ✓" appears; map trail has no gap afterwards |
| 2.4 | Walk/drive past S/F slowly (paddock speed) | NO lap counted (live or recomputed later) |
| 2.5 | END SESSION | Debrief sheet appears: best time, PB context, focus check if set |

## 3. After real runs (at the car, 10 min)

| # | Check | Pass looks like |
|---|---|---|
| 3.1 | Session view | Rate label says `hi-res · ~75 Hz`-ish, NOT "phone trail" or "rebuilt clock" |
| 3.2 | Lap counts | Runs table count == recomputed count; times agree within ~0.2 s |
| 3.3 | Phase zones | Map reads as sane power/brake/corner/coast zones, not confetti (try ZONES/RAW and CORNERS toggles) |
| 3.4 | Playback | ▶ plays in real time; 2×/4× work; scrub during play relocates cleanly |
| 3.5 | Coach | Corners named (T1…); lap selector switches subject; 📍 jumps the map correctly |
| 3.6 | Compare | Scrubber walks all three views; readout matches what the map shows |
| 3.7 | FETCH FULL-RATE (logger connected) | Pulls all session .BINs, charts refresh, no "empty" errors |

## 4. Gates & track tools (once per venue)

| # | Check | Pass looks like |
|---|---|---|
| 4.1 | Gate drag handles | Blue centre moves; gold ends rotate+stretch smoothly; result saved after closing sheet |
| 4.2 | Track walk → auto-splits | Splits land ON the walked line, numbered in driving order, perpendicular |
| 4.3 | Snap placement | Tap near outline → line lands exactly on it |
| 4.4 | OUTLINE toggle | Hides/shows, remembered per track |

## 5. Video & extras (optional, once)

| # | Check | Pass looks like |
|---|---|---|
| 5.1 | 📷 on minimap | Camera preview in the panel, HUD overlaid; ⛶ fullscreen and back without killing REC |
| 5.2 | Record a 1-min clip | Saved .webm plays with HUD burned in, audio present |
| 5.3 | GoPro (HERO9+) | 🎥 menu → GOPRO connects; ● starts/stops camera; session gets videoOffset |
| 5.4 | Video overlay | Open the GoPro/phone clip in the session → sync offset lands close automatically (in-app recordings) |
| 5.5 | SHARE LINK | Uploads; link opens on another phone/incognito and imports |
| 5.6 | Leaderboard | SUBMIT appears on the board; VIEW opens the lap |

## 6. Group day (7 units) — organiser runbook

**Before the event (Yoshi, at home):**

| # | Check | Pass looks like |
|---|---|---|
| 6.1 | ALL 7 boards flashed with CURRENT firmware | Each advertises a unique `RaceLogger-XXXX`; any plain "RaceLogger" = old firmware = auto-connect can cross-grab. Sharpie the 4-char suffix on each board |
| 6.2 | Each board bench-tested once | Section 1 passes per unit |
| 6.3 | Track prepared | Gates + splits placed; Tracks tab → SHARE → link saved somewhere sendable |
| 6.4 | Track link tested with ONE friend | Their phone imports + auto-selects the track (this path is unit-tested but not yet phone-proven) |

**Per friend, at the event (~2 min each):**

1. Open the site (Chrome on Android) → CONNECT → pick *their* unit by suffix.
2. MENU → DRIVER NAME (this is their leaderboard identity — renames later start a fresh entry).
3. Open the shared track link → "imported and selected" alert.
4. Drive. Auto-connect and auto-record own everything from here.

**Watch for during the day:** phones grabbing the wrong unit (means old firmware
snuck through), leaderboard showing fewer drivers than submitted (report — bucket
merge may need widening), share/submit failures on very long sessions.

## 7. Endurance (passive, during the day)

- Battery: note runtime if on 18650.
- Storage: after a full day, History still loads; note any "storage trimmed" banner.
- Reconnects: count how many times auto-reconnect saved you vs manual taps.

---

**Reporting a failure:** the session file (SHARE AS FILE), the status-line
readout at the time (`link / gps / ci / ±m`), and one sentence of what you
expected. That combination has fixed every bug so far.
