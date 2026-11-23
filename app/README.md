# HRM Raw RR — desktop dashboard + recorder

A small, cross-platform (macOS / Linux / Windows) desktop app that connects to
the custom **"HRM Raw RR"** BLE chest strap, records **every** data stream to CSV
on disk, and serves a live browser dashboard with charts.

It is a single Python process (asyncio): `bleak` for BLE and `aiohttp` for a
local web server + WebSocket. The frontend is plain HTML/JS using **uPlot** (canvas charts, loaded from a CDN) — no build
step. The live strip is redrawn every animation frame. Each stream's timestamps
come from a clock fitted to sample index vs arrival time (`static/clock.js`)
that never jumps, and the playout delay adapts to the host's real BLE jitter
(~0.3 s normally, more on hosts that stall, e.g. MacBooks where Wi-Fi and
Bluetooth share a radio), so the bursty packets scroll smoothly.

## What it does

- Scans for the strap **by name** (`Govinda` or `Govinda-XXXX` with the per-chip suffix; pre-v1.0 firmware advertised
  `HRM Raw RR`, which is still matched) — cross-platform and macOS-safe
  (macOS exposes opaque UUIDs, not MAC addresses). If it isn't found, it scans
  again **every minute** (the dashboard shows a countdown).
- **Device picker in the dashboard header**: every scan fills a dropdown with
  nearby devices (the strap is starred). Pick one and press **Connect**, or keep
  *Auto* to find the strap by name; **⟳ Scan** refreshes the list. The choice is
  remembered in `device.json` (`--address` overrides it). **Disconnect** drops
  the link and stops scanning until you press Connect again.
- Subscribes to all streams, tolerating any that are missing on older firmware:
  | Stream   | Characteristic UUID | Payload |
  |----------|---------------------|---------|
  | HR / RR  | `0x2A37`            | flags + HR + RR intervals (1/1024 s → ms) |
  | Raw ECG  | `a1b20002-…`        | uint16 seq + 20× int16 @ 250 or 1024 Hz |
  | ECG info | `a1b20003-…` (read) | u16 sample_hz, u16 raw_batch, u8 sample_bytes, u8 fmt_ver [, u16 acc_div] [, u8 flags: bit0 mains-notched, bit1 60 Hz, bit2 front-end high-pass already compensated] [, u8 compensated corner in 0.1 Hz] — read on connect; absent on older firmware → 250 Hz |
  | HP comp  | `a1b20005-…` (read + write) | u8 flags (bit0 shelf comp, bit1 0.5 Hz high-pass; bit7 in a write = reset to defaults), u16 fc, u16 f0, u16 hpf in 0.1 Hz — read on connect, written only from the dashboard's "strap comp" control (↺ = defaults). Current firmware keeps it in flash across reboots and sleep; older firmware falls back to 5.0 Hz on every reboot |
  | Accel    | `a1b30002-…`        | ~25 Hz; legacy int16 x/y/z + u16 steps (8 B), or batched `u8 n, n×(x,y,z), u16 steps[, u16 ecg_seq, u8 ecg_off]` — v2 carries the ECG position of the last sample, so accel is drawn on the ECG clock |
  | Ectopy   | `a1b40002-…`        | PVC/PAC/artifact classifier + burden |
  | Beat     | `a1b20006-…` (notify + read) | 8 B per beat (one per notify, live; parsed as n × 8 B): u16 counter (+1 per beat, wraps), u32 r_sample_index (the R peak in the strap's output-sample count since boot, the raw-ECG epoch: seq × raw_batch + offset; firmware back-dates the detector's fiducial by R_FIDUCIAL_DELAY_SAMPLES = 2 (~4 ms @ 500 Hz) so it lands on the R of the streamed ECG; firmware before 41fcfc3 used 25 (double-counting the mains notch, which the streamed ECG already has) and puts r_sample_index 23 samples = 46 ms before the R), u16 RR in 1/1024 s (same as 0x2A37). Newer firmware only |
  | Battery  | `0x2A19`            | 1 byte percent (read + notify) |
- **Auto-reconnects** if the BLE link drops (quick retry, then once a minute).
- Records each stream to a timestamped CSV in `recordings/`, flushed after every
  packet so a crash loses at most the last one:
  - `ecg_<session>.csv` — `unix_time, sample_index, adc, rx_time` (`rx_time` = host
    arrival time of the sample's BLE packet; lets `tools/analyze_recording.py`
    measure the real sample rate). `sample_index` counts on past the strap's
    16-bit packet seq, so it only grows (a strap reboot makes it jump).
    Recordings made before this wrap every 65536 packets (~65 min at 500 Hz),
    together with `unix_time`, which is derived from it.
  - `rr_<session>.csv` — `unix_time, hr_bpm, rr_ms`
  - `accel_<session>.csv` — `unix_time, x, y, z, steps, ecg_index` (`ecg_index` =
    the sample's position in the ECG `sample_index` space, with v2 firmware)
  - `ectopy_<session>.csv` — `unix_time, type, coupling_ms, pause_ms, pvc, pac, artifact, total, burden_pct`
  - `battery_<session>.csv` — `unix_time, pct`
  - `beat_<session>.csv` — `unix_time, rx_time, counter, r_sample_index, ecg_index, rr_ms`
    (a1b20006; header only with older firmware). Each beat is placed on the ECG
    file's time base: the ECG seq is the strap's packet number mod 65536, so the
    latest ECG packet's full packet number is the one with that seq nearest the
    beat's (`hub.beat_ecg_index`), and `ecg_index` = r_sample_index minus that
    offset. `unix_time` is then the R peak's time on the strap's clock (the
    ECG's `unix_time` at `ecg_index`), independent of when the notification
    arrived; without raw ECG in the same connection it is the arrival time and
    `ecg_index` is empty. The analysis pages still use `rr_<session>.csv`.
    The counter advances only on beats the strap sends: a counter gap means
    notifications lost on the link (a break in the series), while a time gap
    with consecutive counters is a stretch the strap's RR quality gate
    suppressed as noise. The first beat after such a stretch carries the RR
    across it (possibly clipped at RR_MAX): treat it like a post-gap RR.
    `tools/check_beats.py recordings/beat_<session>.csv` checks a recording:
    counter gaps, r_sample_index monotonic and consistent with rr_ms, and the
    R peak's position relative to `ecg_index` (a constant offset there means
    the strap's fiducial delay needs adjusting; about +23 samples = firmware still on the old value of 25).
  - `meta_<session>.json` — `{"ecg_fs": …}`, the ECG sample rate used for the
    session (read by `tools/analyze_recording.py`)
- Live dashboard at **http://localhost:8770** (opened automatically): rolling
  ECG waveform (optional 50/60 Hz mains notch on the display only — recordings
  stay raw), big HR number + latest R-R interval (the strip's HR lane shows 60000/RR in bpm),
  a signal-averaged beat from −300 to +1200 ms around the R peak (the first
  beat is the mean, the next beat is the individual beats overlaid, newest sharpest),
  zoomable and measurable like the strip, with Clear and CSV download, per-beat
  equalisation before averaging (own baseline removed, QRS amplitude scaled to the
  median, amplitude / shape outliers rejected), and an
  automatic QRST analysis of the mean beat (`static/qrst.js`: P / QRS / T markers,
  PR, QRS, QT, QTc; optional compensation of the front end's high-pass), live HRV (RMSSD, SDNN, pNN50 over a rolling
  5 min window, ectopic/artifact beats excluded, shown as a ~1 min moving average),
  an HRV trend card (per beat, last 2 min, fills from the left then scrolls:
  RMSSD over the trailing 30 s, |ΔRR| per beat and beat-to-beat HR in bpm), RR/HRV tachogram, accelerometer (X/Y/Z in g, tilt rate in °/s estimated from the turning of the acceleration vector, direction-independent magnitude) + step count,
  ectopy counts / burden / event log, and battery. Dark theme. The page
  reconnects its WebSocket by itself if you reload it.

## Install

Needs **Python 3.10+**. The install scripts create a local `.venv`, install the
requirements and check that Bluetooth is usable:

| OS            | Install                                   | Start                    |
|---------------|-------------------------------------------|--------------------------|
| Linux / macOS | `./install.sh`                            | `./run.sh`               |
| Windows       | double-click `install.bat` (or `.\install.ps1`) | `run.bat`         |

Options of `app.py` pass straight through the start scripts, e.g.
`./run.sh --demo` or `run.bat --port 9000`. Re-running the installer reuses the
existing `.venv`; `--force` (Windows: `-Force`) rebuilds it.

Manual install, if you prefer:

```bash
cd ~/hrm-fw/app
python3 -m venv .venv
source .venv/bin/activate          # Windows: .venv\Scripts\activate
pip install -r requirements.txt
```

## Run

```bash
python app.py               # scan for the strap, stream live, open the dashboard
python app.py --demo        # synthetic data — no hardware needed (great for UI testing)
python app.py --demo --demo-fs 1024   # same, simulating the 1024 Hz firmware
python app.py --demo --demo-alternans # plus a 2 min RR alternans / bigeminy episode every 5 min
python app.py --scan        # just list nearby BLE devices and exit
python app.py --address D7:CD:02:7A:05:33   # connect to a specific address / macOS UUID
python app.py --no-open --port 9000         # don't open a browser, custom port
```

Then open http://localhost:8770 (done automatically unless `--no-open`).
Wear the strap and move it a little to wake it if the scan doesn't find it.

### Viewer mode (server)

`--viewer` serves only the analysis pages (Recordings, Daily, Ectopy,
Dynamics, Morph, Report) of the sessions in `--recordings`, read-only: no
BLE, no recorder, no WebSocket, and the write endpoints (alternans cache,
events, clips) are not there, so the alternans result is recomputed in the
browser each time. `/` goes to `/review`, and the "Live dashboard" link is
left out. It can read the folder a live app is recording into; the session
being recorded shows up as of its last reload.

    python app.py --viewer --host 127.0.0.1 --port 8771 --recordings /path/to/recordings

Meant to sit behind a reverse proxy that does TLS and access control (the
data is health data). `--auth-file FILE` (one line `user:password`) adds
HTTP Basic auth in the app itself where there is no such proxy.
`tools/hrm-viewer.service` is a systemd user unit for it.

### Demo mode

`--demo` streams a plausible synthetic ECG (250 Hz), HR/RR beats with
respiratory sinus arrhythmia, accelerometer motion + steps, occasional
PVC/PAC ectopic beats, and a draining battery. It exercises the entire
dashboard and the CSV recorder without any hardware.

## Platform notes

- **Linux** — needs BlueZ with `bluetoothd` running (`systemctl status bluetooth`).
  Scanning normally works as a normal user; if not, ensure your user can access
  BlueETH (e.g. the `bluetooth` group) or run with appropriate capabilities.
- **macOS** — the first run prompts for Bluetooth permission; grant it to the
  terminal / app. macOS uses opaque device UUIDs, so discovery is by name (this
  app already does that).
- **Windows** — Windows 10 (build 16299+) / 11 work out of the box via WinRT.

### Mac with two GPUs: the dashboard opens in its own Chrome window

On a MacBook Pro with an integrated and a discrete GPU, Chrome draws the
charts on the integrated one, and there a trace wider than one device pixel
is rasterised on the CPU: on a 2016 15" model (Intel HD 530 + Radeon Pro 450)
the 1.2 px ECG trace kept a whole core busy and the strip at ~42 fps. The page
therefore defaults to software-rendered canvases, one-device-pixel traces and
30 fps, which is cheap on every machine (`?sw=0`, `?lw=1.2`, `?fps=60` in the
URL change each of them).

On the discrete GPU the wide trace costs 11-12 % of a core, but only a switch
on the command line of a newly started Chrome selects that GPU. So when
`app.py` finds Google Chrome and two graphics chipsets on macOS, it opens the
dashboard in a separate Chrome window with its own profile
(`~/Library/Application Support/HRM Raw RR/chrome-profile`),
`--force_high_performance_gpu`, and `?sw=0&lw=1.2`. The discrete GPU draws
more power on battery: `./run.sh --browser default` uses the default browser
instead, and `--browser chrome-gpu` forces the dedicated window on any Mac.

**Currently disabled:** the dedicated window is commented out in
`browser.py` (`open_dashboard`), so the dashboard always opens in the default
browser and `--browser` has no effect. Uncomment that block to bring it back.

## Reviewing recordings: HRV and fractal analysis

`http://127.0.0.1:8770/review` (the **Recordings** button on the dashboard)
lists the saved sessions. Pick one, drag on the heart-rate chart (or on any
chart below it) to select a period; ◀ ▶ step by the same length, the URL keeps
the session and the period. The session being recorded can be opened too
(⟳ Reload re-reads it).

**Raw ECG** (under the heart-rate chart): the recorded ECG and accelerometer
(X/Y/Z, |a|), browsable like the live strip. A click (without dragging) on
any chart above moves it there, and its window is marked on the heart-rate
chart. Scroll to zoom (from 2 s out to the whole recording; "all" jumps there —
wider than 200 s shows only the HR line), drag to scroll, ← → or ◀ ▶ step one window,
M measures a time span, and there is a display-only mains notch. The session's
beats sit as dots on their QRS peaks with the RR in ms; a hollow dot is a
corrected beat. The beat-to-beat HR (bpm) has its own lane under the ECG
(half its height) on the same time axis; corrected beats are orange squares, and the line breaks at lost beats. This makes it easy to see whether a strange RR is a real beat
or an artifact. The server serves only the window you look at
(`/api/sessions/<id>/ecg?a=&b=`, at most 200 s), found by bisecting the CSV
on its arrival-time column, so it is instant even in multi-GB files. The
samples are placed on the strap's own clock, anchored to the least-delayed
packets around the window, so there is no BLE jitter.

Before any analysis the beats are checked: out-of-range RRs, runs of 5+
identical RRs (the strap repeating a stale value) and RRs more than 20 % off
the local median (artifacts, ectopic beats) are replaced by the median of the
good beats around them. Breaks where beats were lost (dropped link, lost
notifications) are found from the arrival times; no sliding window spans one.
A window with more corrected beats than "max corrected" gets no value.

That corrected series is used for the time-domain HRV (RMSSD, SDNN, pNN50,
Poincaré, DC). The fractal and nonlinear measures (DFA α1 / α2, MFDFA,
Chhabra–Jensen, chaos, determinism) use their own series. In it, PAC / PVC
beats (the strap's events, with the compensatory RR after them), alternans
beats and other unusual but real beats stay in: they are part of the heart's
dynamics, and treating them as corrections would break the windows. Only
errors are replaced there: out-of-range RRs, stale runs, a false R peak (a short RR that adds up to about one normal RR with a
short neighbour) and a missed beat (RR ≥ 1.75 × the local median that does not
follow a premature beat). The strap's ARTIFACT events are not used for
this, since most of them mark a noisy ECG around a normal RR. Short breaks (a few lost notifications) do not
cut these windows either: the lost beats count as errors in the window's
"max corrected" budget, so only a window with too many errors or a long break
gets no value. The summary shows both percentages ("corrected" and
"fractal errors"). The exercise-threshold α1 (below) still uses the corrected
series, as in the literature.

Over time (sliding windows, all charts share the time axis):
- RR tachogram with the corrected beats and the strap's PAC / PVC marks,
- DFA α1 (4–16 beats, "window", default 2 min) and α2 (16–64 beats, "MF window"),
- multifractal spectrum width Δα and peak position α0, by MFDFA and by
  Chhabra–Jensen (q = −q … +q, "MF window", default 5 min),
- RMSSD and SDNN, and movement (SD of |a|, 10 s bins) for context.

Chaos or noise (live under the RR histogram, and on the review page):
- Lyapunov divergence curve (Rosenstein) against shuffled and phase-randomised
  surrogates, with the RQA determinism (DET);
- noise titration (Poon & Barahona): Volterra–Wiener models, linear against
  nonlinear (F-test); the white noise (% of the RR SD) needed to hide the
  nonlinearity is the noise limit, 0 = no chaos detected;
- complexity–entropy plane (Bandt–Pompe, Rosso 2007, 4-beat order patterns)
  with the 1/f^k noise curve and chaotic maps for reference.
They run in a Web Worker; on the review page the noise limit and the
complexity above the noise curve are also plotted over time (MF window).

For the selected period: time-domain values, SD1/SD2, α1/α2, the Fq(n)
log-log plot, the f(α) spectra of both methods, h(q) and the Poincaré plot.
Chhabra–Jensen needs a positive measure: |ΔRR| (default) or the RR intervals
(those are nearly uniform, so the spectrum comes out very narrow).

## Beat timing: each beat warped onto the averaged beat (DTW)

`/morph` (or **Beat DTW** on the review page's raw-ECG card: the 2 minutes
around the strip). For a chosen period (up to 10 min) of a recording:

- **Beats from the ECG itself.** The R peaks are found in the raw ECG
  (5–25 Hz QRS energy, adaptive threshold, then the R extreme refined to a
  fraction of a sample). The strap's beat times are not used: they are placed
  from BLE arrival times and can be off by a few hundred ms when the link
  stalls. The app's artifact / ectopy rules run on the RR of these beats.
- **Reference beat.** Every beat is cut out from R − before to R + after
  (default: a third and 60 % of the median RR), aligned on its R by
  cross-correlating the QRS, its PR segment set to zero and its amplitude
  scaled to the reference's QRS. The mean (or median) of the clean beats is
  the reference. Beats whose neighbouring QRS falls inside the window stay
  out of it. All filtering is zero-phase, so nothing shifts in time.
- **DTW.** Each beat is warped onto the reference (amplitude and/or slope,
  within ± max shift, with a cost per warping step — *stiffness* — so noise
  does not bend the path). For every point of the reference cycle, the timing
  deviation Δ(t) = (where it is in this beat) − (where it is in the
  reference), both from R. Positive: later in this beat; a later T wave means
  a longer QT.
- **Kernel method (default).** One beat = one heart cycle as it happens,
  P–QRS–T, cut where it naturally ends: in the quiet TP stretch between the T
  wave and the next P wave. That point is found on the DTW average of the R–R
  intervals (the middle of the calmest stretch between the T peak and the P
  peak), then mapped into every interval by its warping, so each boundary
  sits at that beat's own TP. Every clean beat is warped onto the period's
  DTW average (DBA, 3 passes); the *kernel* of a beat is the mean shape and
  timing of its `n` clean neighbours (around it, or only before it), never
  itself, so it follows slow changes (exercise, calming down). Each beat is
  then warped onto its own kernel with its R pinned (the parts before and
  after it apart), so nothing slips from beat to beat; timing is measured
  from its own R. *Signal vs kernel train* shows the real ECG against the
  kernels laid at the real R peaks, with the deviation along the signal.
  *Fixed reference* is the earlier method: one averaged beat for the whole
  period.
- **Baseline and artifacts (kernel method).** The baseline is a cubic spline
  through the isoelectric level before every R (PR segment), subtracted from
  the ECG (no high-pass ringing after a DC step; ST and T untouched); a 0.5 Hz
  high-pass is the alternative. Every cycle gets quality scores, each a robust
  z against the period (median ± MAD): distance to its kernel, correlation
  with it, R amplitude (and > 25 % off), baseline step between its R peaks
  (and > 10 % of the R), high-frequency (> 40 Hz) noise; a raw value stuck at
  the rail is saturation. Weaker evidence (0.6 × the threshold) counts when
  the strap's own beat disagrees with the ECG R or the accelerometer shows
  movement. Artifact cycles leave the kernels (which are then rebuilt) and the
  statistics; on the heat map they are blank (or shown), the lane under it
  plots the score with the threshold and red ticks.
- **Beat categories (kernel method).** Each clean beat is described by its
  timing deviation Δ(t) and its shape left after the warping (warped beat −
  kernel), both binned along the beat from the P onset to the T end (the flat
  TP ends carry no timing), the two blocks weighted equally (or
  either alone). PCA (90 % of the variance), then k-means; the number of
  groups (2–6, or fixed) by the silhouette, with no group under 3 % of the
  beats. Isolated beats (far from their 5th nearest neighbour) and beats far
  from their group's centre are outliers. Shown: the beats on PC1/PC2 (click
  one to open it), the mean Δ(t) and the mean waveform per group, coloured
  ticks on the lane, and a table of what goes with each group: RR, the change
  of RR after the beat, movement, how spread through the period it is. RR and
  movement are not used for the grouping, so a group that is only a heart
  rate or a movement shows in the table. A silhouette under 0.25 means the
  beats vary continuously rather than in kinds.
- **Charts.** The beat against the reference, with the matching lines and the
  warped beat. Δ(t) of the beat against the period's median and middle half.
  A heat map of Δ for every beat (x: time, y: ms from R) with RR and the DTW
  distance under it. Δ at a chosen phase (click; default the T-wave peak)
  against the RR before the beat: its slope is the QT–RR relation, if the
  phase is on the T wave.

## Daily summary: resting HRV against your own baseline

`http://localhost:8765/daily` (also linked from the dashboard and the review
page). HRV from an arbitrary stretch says little — movement, posture and
talking move it more than recovery does — so this page uses only **resting
windows**: 5 minutes in which the accelerometer shows the strap still (and
the minute before), with no lost beats and at most 5 % corrected beats.
Recordings without accelerometer data (older firmware) are included but shown
hollow; "movement-checked only" leaves them out.

Per window: HR, RMSSD / **lnRMSSD**, SDNN and the **deceleration capacity**
(DC, Bauer 2006: phase-rectified signal averaging of the beats where the
heart slows; vagal, robust to artifacts and trends). Per day (night 21–09 by
default, counted to the morning's date): the median of its windows (DC pooled
over all anchors), a 7-day rolling mean, and the normal range = mean ± 0.5 SD
of the preceding 30 days (from 5 days of data). Days outside it are coloured;
the 7-day mean leaving the band is the meaningful signal. Click a window or a
table row to open it on the review page, which also shows lnRMSSD and DC for
any selected period.

The windows are found on the server (`recordings.rest_windows`), cached per
session; the first load reads all accelerometer files and takes a few seconds.

## Exercise: how much a workout tires you

A card on the live dashboard (over the last 30 min … whole session, every
10 s) and on the review page (for the selected period), from `exercise.js`:

1. **DFA α1 against HR** (Rogers, Gronwald): 2-min windows every 10 s;
   windows where HR changed more than 15 bpm are left out (transients read
   high). A linear fit gives HRVT1 (α1 = 0.75, ~ aerobic threshold) and
   HRVT2 (0.5). Fatigue = lost durability: the last third of the exercise
   gives a lower threshold HR, or a lower α1 at the same HR or at the same
   cadence, than the first.
2. **Decoupling**: cadence/HR, second half against the first, at the
   period's typical cadence (± 8 %); under 5 % is good. Without step data:
   HR drift only.
3. **Heart rate recovery (HRR60)**: HR drop in the 60 s after each bout —
   bouts end where the step counter shows moving turning into standing, or,
   without step data, at HR peaks. Getting smaller through a session: fatigue.
4. **Training load**: Banister and Edwards TRIMP, minutes in the 5 zones.

The verdict counts the four signs. HR max, HR rest and sex (Banister weights)
are set on the card and shared by both pages. Cadence comes from the
strap's step counter (accel CSV, `steps` column), per 10 s bin.

## RR alternans / bigeminy

One detector for everything (`static/alternans.js`): the live dashboard, the
review page, the daily view and the episode report run it on the same input,
the session's beats as the server reconstructs them from `rr_<session>.csv` (the
live page reads the session being recorded every 15 s), so a stretch gives the
same result live and later from the file.

- **Detector.** A window of 12 normal beats (no strap PVC, no lost beat, RR
  300–2000 ms) qualifies when the sign of ΔRR alternates in ≥ 80 % of the
  consecutive pairs, the median |ΔRR| is ≥ 80 ms, and the short and the long
  intervals are each steady (SD of every other RR ≤ 0.5 × the median |ΔRR|:
  without this an irregular rhythm such as atrial fibrillation alternates in
  sign by chance often enough to pass). An episode starts after 12 qualifying
  beats in a row and ends after 8 that do not (at once at a lost beat or a PVC).
  Its beats are ALT-SHORT / ALT-LONG (RR below / above the mean of its
  neighbours), not artifacts. A stretch whose short + long interval is under
  1.35 × the median R-R of the minute around it is one beat counted twice (a T
  wave or noise taken for an R) and is rejected. Prematurity during an episode
  is measured against the median of its LONG intervals (the overall local
  median is dragged down by the alternation itself). The parameters form a key
  (`v1-w12-…`) stored with every cached result.
- **HRV.** Episode beats are left out of the live RMSSD / SDNN / pNN50 card; the
  review page marks them corrected and shows the period's HRV both ways.
- **Split averaged beat.** Inside the episodes the ECG's own R peaks are taken,
  the beats ending a short R-R (A) and a long one (B) averaged apart (R-aligned,
  0.5–40 Hz, beats whose shape is far from the group's median left out), and
  each mean delineated (`qrst.js`): PR, P onset from R, P amplitude and
  duration, QRS, plus the correlation of the two P waves (−250 … −40 ms). A
  different P wave or PR in A suggests premature atrial beats; overlapping P
  waves a sinus-origin alternation (a hint from a single-lead strap, not a
  diagnosis).
- **Live.** The Ectopy card counts episodes, total time and % of the monitored
  time, says when an episode is going on, lists the last ones, and how many of
  the strap's ARTIFACT labels fall inside them. Under the signal-averaged beat:
  the split average of the latest episode (its last 3 min, refreshed every
  minute while it lasts). Every finished episode is saved, ±30 s of every
  stream (ECG, RR, accelerometer, ectopy, battery), to
  `recordings/clips/<session>_alt_<HHMMSS>/` with a `meta.json`; the recorder
  writes every stream anyway, so the clip is cut from the session's files (no
  separate ring buffer). **Mark event** saves the note and ±60 s the same way;
  **Save note** only the note (`events_<session>.jsonl`).
- **Review page.** A card lists every episode of the recording (start, end,
  duration, beats, mean short / long RR, median |ΔRR|, prematurity); a click
  moves the charts to it (±2 min, ECG strip at its start) and computes its
  split average; *Analyse selected range* does it for the episodes inside the
  selection (at most 15 min of ECG). Episodes are shaded on the RR chart, their
  beats orange.
- **Daily view.** Every recording's result is cached in
  `recordings/analysis/alternans_<session>.json` with the rr file's size and
  mtime and the parameter key; the page analyses the recordings without a
  valid cached result (with progress) and stores it. A map of the days across
  the hours (grey: recording, orange: episodes; click: open it) and a table per
  day: episodes, total, % of the recorded time, when.
- **Episode report** (`/report#s=<session>&a=&b=`, *Report (PDF)* on the review
  card): one A4 landscape page to print or save as PDF, from a saved recording
  or the one being recorded. Header with the date, device, sample rate, source
  and the filter note; three 10-s ECG strips at 25 mm/s and 10 mm/mV on an ECG
  grid (episode onset, mid-episode, the nearest stretch without alternation),
  with the R-R of every beat; the RR tachogram of the episode ±2 min (shaded);
  the Poincaré plot, episode against other beats; the split average with its
  metrics; a summary (episodes, total time, strap PVC / PAC / ARTIFACT, HR
  range, RMSSD with and without the episodes, the user's notes). The strap's
  ADC-to-mV scale is not known: the page asks for the counts per mV (default
  1500, an estimate) and says so on the page.
- **Multi-day report** (`/report#from=YYYY-MM-DD&to=YYYY-MM-DD`, *Multi-day
  report (PDF)* on the daily view, last 30 days by default): two A4 landscape
  pages built from the per-recording cache (recordings not yet analysed are
  analysed first). Page 1: totals (days, time with signal, episodes, time in
  episodes and its share, longest episode, mean short / long R-R, |ΔRR|,
  prematurity, median HR, the strap's PVC / PAC / ARTIFACT labels), the share
  of each clock hour spent in an episode, a day × hour map and a table per day.
  Page 2: 10-s strips from the middle of the three longest episodes (from
  different days when there are), the split average over the longest episodes
  (at most 15 min of ECG, one sample rate), the longest episodes and the notes.
  The cache keeps per clock hour the time with signal, the strap's labels and
  the median R-R for this.

## ECG ectopy: bigeminy from the raw ECG

`/ectopy#s=<session>[&a=&b=]` (*ECG ectopy* on the review page's alternans card,
for the selected period) analyses the raw ECG itself (`static/ectopy.js`, in a
Web Worker), independent of the strap's own ectopy labels:

- **R peaks**: band-pass 5–25 Hz, energy envelope, adaptive threshold with
  search-back, 250 ms refractory, peak refined on the 0.5–40 Hz trace (the
  lead's dominant polarity). A long interval is searched once more with the
  QRS template (a beat lost in noise). R-Rs across lost ECG samples are not
  used — never a pause.
- **Signal quality** per beat (sqi 0–1): noise between the QRS complexes, EMG,
  accelerometer movement, and the QRS correlation with the dominant template
  only when the surroundings are noisy too. Only a bad signal makes an
  ARTIFACT; an irregular R-R in a clean signal never does. A long R-R
  (> 1.5 × sinus) in a noisy interval is an artifact, in a quiet one a pause.
- **Sinus R-R**: the median of the clean beats of the last 5 min, leaving out
  alternating and early beats and their neighbours; inside a long bigeminy
  (few clean beats) the upper quartile of the R-Rs around, i.e. the long ones.
- **Bigeminy**: dRR changes sign beat to beat with |dRR| ≥ max(80 ms, 8 % of
  sinus); 6 alternating R-Rs start an episode, 2 non-alternating pairs end
  it; short / long 0.70–0.92 with a robust CV (MAD) < 0.10. Type from
  short + long: < 1.97 × sinus → PAC; 2 × sinus ± 3 % with a wide or
  different QRS → PVC; mean R-R above 1.03 × sinus → GROUPED_BLOCK_SUSPECT.
  Episodes less than 30 s apart make a bout. A slow breathing wave never
  changes sign beat to beat, so it does not alternate. **Trigeminy**: an early
  beat exactly every third beat, ≥ 3 cycles.
- **PAC / PVC**: QRS like the template (r ≥ 0.9) and not wide → PAC, otherwise
  PVC; wide = ≥ 120 ms *and* 40 ms over the recording's usual QRS width (a
  strap's filters can make every QRS measure wide). The P wave rules nothing out (an atrial focus near the sinus
  node has the same P).
- **Output**: per beat label, R-R, coupling, pause, sqi, QRS correlation and
  width, sinus R-R (CSV); per episode start, end, pairs, short / long, ratio,
  sinus R-R, (S + L) / sinus, type, mean HR, movement, posture (from the
  gravity vector against the one seen while walking; "–" when the recording
  has no steps); burden and its hourly counts; the share of R-Rs HRV has to
  leave out. Charts: the R-R tachogram with the episodes, and the early-beat
  burden per bin against the strap firmware's PAC / PVC labels.

Validated on the 2026-11-19 22:52 recording (49 min, lying, deep breathing at
the end): bigeminy at 0–3, 10–13, 18–23 and 28–37.6 min, short ≈ 805 ms /
long ≈ 970 ms, ratio 0.84, sinus ≈ 946 ms, S + L ≈ 1.85 × sinus → PAC; about
11 % of the beats in bigeminy, 14 % early in all (the firmware: 0.16 %);
the 1.5–2 s R-Rs of minutes 18–23 are artifacts; the 18-s ECG gap at 48.5 min
makes no pause.

## R-R dynamics: nonlinear methods in sliding windows

`http://127.0.0.1:8770/dynamics` (**Dynamics** in the page headers; from the
Recordings page it opens the selected period) applies methods beyond HRV /
DFA / MFDFA to a recording's R-R series. Everything is computed in the browser
(`static/dynamics.js`, own implementations, in a Web Worker), so nothing has to
be installed. By default it uses the series with only errors replaced
(PAC / PVC / alternans kept, as for the fractal measures); "corrected"
replaces the ectopic beats too, "as recorded" uses nothing but the range check.

Besides the R-R, two more signals per beat come from the chest
accelerometer (`/api/sessions/<id>/accel`, averaged to 5 Hz):
- **Respiration:** the band-passed accelerometer (15-s mean removed, 1-s
  mean), projected on its dominant direction in 30-s blocks, clipped at
  4 robust SDs. On the 2026-11-19 recording breathing was at 0.11–0.15 Hz.
- **Movement:** the RMS of |a| around its 8-s mean.

**Over time:** one value per window of N beats (default 300, every 30 beats).
A window with more errors + lost beats than "max errors" is skipped. The lanes:
- **R-R**, respiration and movement.
- **HVG λ** (horizontal visibility graph; Luque 2009). The tail of the degree
  distribution is exponential, and for i.i.d. noise λ = ln 3/2 = 0.405.
  Below that: chaotic. Above: correlated noise. Much above: periodic.
- **Ordinal patterns:** complexity C, and C above the 1/f^k-noise curve
  (complexity–entropy plane, Rosso 2007, 4-beat patterns). Also forbidden
  5-beat patterns as a z-score against shuffled data.
- **Dispersion entropy** (Rostaghi & Azami 2016, 6 classes, m = 2).
- **RCMSE complexity index** (Wu 2014, m = 2, r = 0.15 SD, scales 1–5).
- **0–1 test K** (Gottwald & Melbourne, correlation method). K ≈ 0 means
  regular, K ≈ 1 means chaotic *or* noisy.
- **Forecasting:** simplex forecast skill ρ for the next beat (Sugihara–May,
  embedding dimension E), and the S-map gain ρ(θ = 2) − ρ(0). A positive gain
  means state-dependent, nonlinear dynamics.
- **CCM** (convergent cross mapping; Sugihara 2012) between R-R and
  respiration, both directions. "RR xmap resp" high means respiration is
  written into the R-R dynamics (RSA).
- **Distance correlation** of R-R with respiration and with movement.
- **Matrix profile** of the whole recording (STOMP, z-normalised, "motif"
  beats long; stretches with errors or breaks are left out). Low values are
  repeating motifs, high values are discords (anomalies).

**Selected period** (drag on any lane; at most the middle 1500 beats are
analysed). Each method is compared with surrogates: shuffled data, and IAAFT
(same values and power spectrum, nonlinear structure destroyed).
- **Visibility graph:** degree distribution against the i.i.d. law. λ, with
  IAAFT surrogates and the KL distance.
- **Complexity–entropy plane:** the windows inside the period and the whole
  period.
- **All 120 5-beat ordinal patterns,** sorted, with the forbidden ones marked.
  Their count is shown against shuffled and IAAFT surrogates.
- **RCMSE over up to 20 scales,** against shuffled and IAAFT surrogates.
- **0–1 test:** the (p, q) walk and the median K, plus the K of IAAFT surrogates.
- **Forecasting:** simplex ρ against E (1–8), and S-map ρ against θ.
- **Predictability test:** simplex skill of the data against 19 IAAFT
  surrogates, as a z-score and a rank. A simplex / S-map forecaster stands in
  for the LSTM / gradient boosting of the usual recipe.
- **Hankel DMD** (16 delays, rank 10): a linear Koopman approximation.
  Eigenvalues are shown on the unit circle, with frequencies in Hz via the
  mean R-R. This is done for the R-R alone and with respiration.
- **Persistent homology** (Vietoris–Rips H0 / H1). The delay embedding uses
  E = 3, with τ where the autocorrelation drops below 1/e. 80 max-min
  landmarks, triangles up to the enclosing radius. The longest loop is shown
  against 9 IAAFT surrogates.
- **Matrix profile of the period:** the best motif pair and the strongest
  discord.
- **CCM convergence curves:** R-R ↔ respiration and R-R ↔ movement, against
  the library size.
- **dCor and normalised HSIC over lags ±8 beats,** with 95 % permutation
  thresholds (99 permutations) at lag 0.
- **PCMCI with partial correlation** (Runge 2019, lags 1–6 beats,
  α = 0.01): a causal graph of R-R, respiration and movement.
- **SINDy** (STLSQ, polynomials up to degree 2). It fits the next R-R from
  the last two R-Rs (and respiration) on the first 70 %, and is tested on the
  rest against a linear model with the same inputs.

Most of these tests assume long, stationary, clean series. On R-R they are
best read as comparisons between periods and against the surrogates. On the
2026-11-19 22:52 recording (13 min at rest) every window and the selection
took a few seconds. On the whole 32-hour 2026-11-20 recording (86 000 beats)
the windows plus the matrix profile took about 100 s.

## Packaging (optional, later)

Can be bundled into a single executable with PyInstaller, e.g.:

```bash
pip install pyinstaller
pyinstaller --onefile --add-data "static:static" app.py   # Windows: use ';' instead of ':'
```

The `static/` folder (index.html, app.js, style.css) must ship alongside the
binary — the `--add-data` flag above does that.

## Files

```
app/
├── app.py            # entry point: CLI, wires server + data source, opens browser; --viewer: read-only analysis server
├── config.py         # UUIDs, device name, sample rates
├── parsers.py        # exact byte-layout parsers (match ~/hrm-fw/host/)
├── recorder.py       # per-stream CSV writer (flushes every packet)
├── hub.py            # fans events out to CSV + all WebSocket clients
├── ble_source.py     # scan / connect / subscribe / auto-reconnect (bleak)
├── demo_source.py    # synthetic data generator (--demo)
├── webserver.py      # aiohttp: serves the dashboard + /ws, the review page + /api/sessions (+ /ecg raw window), /daily + /api/rest, /morph,
│                     # /report, /ectopy, /dynamics (+ /api/sessions/<id>/accel); alternans cache (/api/alternans, /api/sessions/<id>/alternans), events, clips
├── recordings.py     # reads saved sessions back for the review page (beats, lost-beat breaks, activity + cadence, raw ECG windows), resting windows for /daily
├── static/           # index.html + app.js + style.css (uPlot via CDN);
│                     # review.html + review.js + hrv.js (HRV / DFA / MFDFA / Chhabra–Jensen), ecgview.js (raw ECG strip)
│                     # morph.html + morph.js + dtw.js (beat timing against the averaged beat, DTW; runs in dtw_worker.js)
│                     # alternans.js (RR alternans detector, split average), altview.js, altlive.js, altdaily.js, report.html + report.js
│                     # ectopy.html + ectopy_page.js + ectopy.js (raw-ECG ectopy / bigeminy analysis; runs in ectopy_worker.js)
│                     # dynamics.html + dynamics_page.js + dynamics.js (R-R nonlinear dynamics; runs in dynamics_worker.js)
├── recordings/       # CSV output (created on first run)
├── requirements.txt
├── install.sh / run.sh                 # Linux + macOS installer / launcher
└── install.ps1 / install.bat / run.bat # Windows installer / launcher
```
