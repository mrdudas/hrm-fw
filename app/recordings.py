"""Read back saved sessions for the review page (/review).

A session is the set of <stream>_<YYYYmmdd_HHMMSS>.csv files the recorder wrote.
The review page needs the beat series, so this turns rr_<session>.csv into
beat times + RR intervals and marks where beats were lost:

  The strap sends one 0x2A37 notification per beat (sometimes 2-3 RRs in one),
  stamped with the host's arrival time. Arrival jitters and comes in bursts, but
  only ever LATE, so (arrival - sum of RR so far) follows a floor that only steps
  up when beats are missing (a lost notification, a dropped link). The floor is
  the minimum over the following packets; a step of more than ~half a beat is a
  gap, and its size says how many beats are missing.

Results are cached per file (path, size, mtime), so the session being
recorded right now can be reviewed too -- it is re-read when it grew.
"""
import bisect
import json
import math
import os
import re

SESSION_RE = re.compile(r"^\d{8}_\d{6}$")
ACC_G = 16384          # LSB per g (SC7A20, +-2 g, left-justified int16)
ACT_BIN_S = 10         # activity: one value per 10 s
FLOOR_AHEAD = 40       # packets to look ahead for the arrival-time floor

_cache = {}


def _cached(path, fn):
    try:
        st = os.stat(path)
    except OSError:
        return None
    key = (path, st.st_size, st.st_mtime)
    hit = _cache.get((path, fn))
    if hit and hit[0] == key:
        return hit[1]
    val = fn(path)
    _cache[(path, fn)] = (key, val)
    return val


def _rows(path):
    """Data rows of a CSV as lists of strings (header skipped, torn last line dropped)."""
    with open(path, newline="") as f:
        next(f, None)
        for line in f:
            if line.endswith("\n"):
                yield line.rstrip("\r\n").split(",")


def list_sessions(outdir):
    out = []
    try:
        names = os.listdir(outdir)
    except OSError:
        return out
    for name in names:
        if not (name.startswith("rr_") and name.endswith(".csv")):
            continue
        ses = name[3:-4]
        if not SESSION_RE.match(ses):
            continue
        info = _cached(os.path.join(outdir, name), _rr_summary)
        if info and info["beats"] > 0:
            out.append({"id": ses, **info})
    out.sort(key=lambda d: d["id"], reverse=True)
    return out


def _rr_summary(path):
    first = last = None
    n = 0
    for r in _rows(path):
        try:
            t = float(r[0])
        except (ValueError, IndexError):
            continue
        if first is None:
            first = t
        last = t
        n += 1
    return {"start": first, "end": last, "beats": n} if n else {"beats": 0}


def load_session(outdir, ses):
    if not SESSION_RE.match(ses):
        raise ValueError("bad session id")
    rr_path = os.path.join(outdir, f"rr_{ses}.csv")
    if not os.path.exists(rr_path):
        raise FileNotFoundError(ses)
    beats = _cached(rr_path, _beats)
    ecto = ecto_on_beats(beats, _cached(os.path.join(outdir, f"ectopy_{ses}.csv"), _ectopy) or [])
    act = _cached(os.path.join(outdir, f"accel_{ses}.csv"), _activity) or {"t": [], "v": [], "spm": []}
    meta = {}
    try:
        with open(os.path.join(outdir, f"meta_{ses}.json")) as f:
            meta = json.load(f)
    except (OSError, ValueError):
        pass
    return {"id": ses, "beats": beats, "ectopy": ecto, "activity": act,
            "meta": {k: meta[k] for k in ("ecg_fs", "ecg_info", "hp_cfg") if k in meta}}


def _beats(path):
    packets = []                       # (arrival, [rr ms ...])
    for r in _rows(path):
        try:
            t, rr = float(r[0]), float(r[2])
        except (ValueError, IndexError):
            continue
        if packets and packets[-1][0] == t:
            packets[-1][1].append(rr)
        else:
            packets.append((t, [rr]))
    if not packets:
        return {"t": [], "rr": [], "gap": []}
    # offset of each packet: arrival minus the RR sum up to and including it
    off, cum = [], 0.0
    for t, rrs in packets:
        cum += sum(rrs) / 1000
        off.append(t - cum)
    # floor: min over the packets that follow (late arrivals only raise it)
    floor = [0.0] * len(off)
    win = []
    for i in range(len(off) - 1, -1, -1):
        win.append(off[i])
        if len(win) > FLOOR_AHEAD:
            win.pop(0)
        floor[i] = min(win)
    # A step in the floor between neighbouring packets is a gap (the slow
    # drift between the strap's and the host's clocks never makes one). Beat
    # time = floor + RR sum: smooth on the strap's clock, jumping at gaps.
    ts, rr_out, gaps = [], [], []
    cum = 0.0
    for i, (t, rrs) in enumerate(packets):
        missing = 0
        if i:
            step = floor[i] - floor[i - 1]
            if step > 0.6 * rrs[0] / 1000:
                missing = max(1, round(step / (rrs[0] / 1000)))
        for k, rr in enumerate(rrs):
            cum += rr / 1000
            ts.append(round(floor[i] + cum, 3))
            rr_out.append(rr)
            gaps.append(missing if k == 0 else 0)
    return {"t": ts, "rr": rr_out, "gap": gaps}


def _ectopy(path):
    out = []
    for r in _rows(path):
        try:
            out.append([float(r[0]), r[1], int(r[2] or 0), int(r[3] or 0)])
        except (ValueError, IndexError):
            continue
    return out


ECTO_MATCH_MS = 6      # |RR - coupling| + |next RR - pause| of the same beat
ECTO_LOOK = 8          # beats before the report to look for it
ECTO_MAX_LAG = 10.0    # s: a report this long after the beat is not about it


def ecto_on_beats(beats, ecto):
    """Strap ectopy reports -> rows on the beat they are about.

    The CSV time is when the report arrived over BLE: one beat after the early
    beat (the strap waits for the pause) plus the radio delay -- not when the
    heart did anything. The report carries the early beat's coupling and pause,
    which are that beat's RR and the next one: so the beat is found in the RR
    series (before the report, best match within ECTO_MATCH_MS) and the row
    takes its time. Rows: [beat time, type, coupling_ms, pause_ms, matched];
    matched 0: no such RR pair (e.g. the strap left the beat out of the RR
    stream) -- then the beat nearest arrival - pause, as before."""
    t, rr = beats.get("t", []), beats.get("rr", [])
    out = []
    for e in ecto:
        ta, typ, c, p = e[0], e[1], e[2], e[3]
        j = bisect.bisect_right(t, ta + 0.05)
        best, be = None, ECTO_MATCH_MS + 1e-9
        for k in range(max(1, j - ECTO_LOOK), min(j + 1, len(t) - 1)):
            err = abs(rr[k] - c) + abs(rr[k + 1] - p)
            if err <= be and ta - t[k] <= ECTO_MAX_LAG:
                best, be = k, err              # ties: the later beat
        if best is not None:
            out.append([t[best], typ, c, p, 1])
            continue
        want = ta - p / 1000.0
        k = bisect.bisect_left(t, want)
        near = [i for i in (k - 1, k) if 0 <= i < len(t) and abs(t[i] - want) < 0.6]
        tb = t[min(near, key=lambda i: abs(t[i] - want))] if near else want
        out.append([round(tb, 3), typ, c, p, 0])
    out.sort(key=lambda r: r[0])
    return out


def _activity(path):
    """Per ACT_BIN_S: movement = standard deviation of |a| in g (0 = still),
    and cadence = steps per minute from the strap's step counter (uint16,
    wraps; a jump back that is not a wrap is a counter reset)."""
    out_t, out_v, out_spm = [], [], []
    cur, n, s, ss, st = None, 0, 0.0, 0.0, 0
    prev = None
    for r in _rows(path):
        try:
            t = float(r[0])
            x, y, z = int(r[1]), int(r[2]), int(r[3])
        except (ValueError, IndexError):
            continue
        try:
            steps = int(r[4])
        except (ValueError, IndexError):
            steps = None
        b = int(t // ACT_BIN_S)
        if b != cur:
            if n > 5:
                mean = s / n
                out_t.append(cur * ACT_BIN_S + ACT_BIN_S / 2)
                out_v.append(round(max(0.0, ss / n - mean * mean) ** 0.5, 4))
                out_spm.append(round(st * 60 / ACT_BIN_S, 1))
            cur, n, s, ss, st = b, 0, 0.0, 0.0, 0
        if steps is not None:
            if prev is not None:
                d = steps - prev
                if d < 0:
                    d += 65536
                if d <= 500:                # more: the counter was reset (strap restart)
                    st += d
            prev = steps
        a = (x * x + y * y + z * z) ** 0.5 / ACC_G
        n += 1
        s += a
        ss += a * a
    return {"t": out_t, "v": out_v, "spm": out_spm}


def load_accel(outdir, ses):
    """The accelerometer averaged to ACC_DEC_HZ (g, per axis), for the /dynamics
    page's respiration and movement signals: {"t": [...], "x", "y", "z"}."""
    if not SESSION_RE.match(ses):
        raise ValueError("bad session id")
    path = os.path.join(outdir, f"accel_{ses}.csv")
    if not os.path.exists(path):
        raise FileNotFoundError(ses)
    return _cached(path, _accel_dec) or {"t": [], "x": [], "y": [], "z": []}


ACC_DEC_HZ = 5


def _accel_dec(path):
    out = {"t": [], "x": [], "y": [], "z": []}
    cur, n, sx, sy, sz = None, 0, 0.0, 0.0, 0.0
    for r in _rows(path):
        try:
            t = float(r[0])
            x, y, z = int(r[1]), int(r[2]), int(r[3])
        except (ValueError, IndexError):
            continue
        b = int(t * ACC_DEC_HZ)
        if b != cur:
            if n:
                out["t"].append(round((cur + 0.5) / ACC_DEC_HZ, 2))
                out["x"].append(round(sx / n / ACC_G, 5))
                out["y"].append(round(sy / n / ACC_G, 5))
                out["z"].append(round(sz / n / ACC_G, 5))
            cur, n, sx, sy, sz = b, 0, 0.0, 0.0, 0.0
        n += 1
        sx += x
        sy += y
        sz += z
    return out


# ---------- resting windows (daily summary page, /daily) ----------
#
# HRV from a random stretch of a recording says little: movement, posture and
# talking change it more than recovery or stress do. The daily summary uses
# only REST_WIN_S windows in which the accelerometer shows the strap lying
# still -- for the whole window and SETTLE_S before it -- with no lost beats
# and few corrected ones. Each window gives HR, RMSSD (lnRMSSD), SDNN and the
# deceleration capacity; the page groups them into days.

REST_WIN_S = 300          # window length (the usual short-term HRV recording)
REST_STEP_S = 30          # a failed window: try again this much later
SETTLE_S = 60             # still for this long before the window, too
REST_G = 0.015            # activity (SD of |a| per 10 s, g) at or below = still
REST_MAX_BAD = 0.05       # at most this share of corrected beats
RR_MIN, RR_MAX = 250, 2500
DEV_MAX = 0.2
STALE_RUN = 5

_rest_cache = {}


def clean(rr, gap):
    """Artifact / ectopic beats replaced by the local median of good beats --
    the same rules as HRV.clean in static/hrv.js. Returns (rrc, bad)."""
    n = len(rr)
    bad = [not (RR_MIN <= v <= RR_MAX) for v in rr]
    i = 0
    while i < n:                                  # stale repeats (old firmware)
        j = i + 1
        while j < n and rr[j] == rr[i]:
            j += 1
        if j - i >= STALE_RUN:
            for k in range(i, j):
                bad[k] = True
        i = j
    W, SEARCH = 5, 40
    med, dev = [0.0] * n, [False] * n
    for i in range(n):
        buf, c = [], 0
        for j in range(i - 1, max(0, i - SEARCH) - 1, -1):
            if not bad[j]:
                buf.append(rr[j]); c += 1
                if c == W:
                    break
        c = 0
        for j in range(i + 1, min(n - 1, i + SEARCH) + 1):
            if not bad[j]:
                buf.append(rr[j]); c += 1
                if c == W:
                    break
        if buf:
            buf.sort()
            m = buf[len(buf) >> 1]
            med[i] = m
            if not bad[i] and abs(rr[i] - m) > DEV_MAX * m:
                dev[i] = True
        else:
            med[i] = min(RR_MAX, max(RR_MIN, rr[i]))
    bad = [b or d for b, d in zip(bad, dev)]
    return [med[i] if bad[i] else rr[i] for i in range(n)], bad


def deceleration_capacity(rrc, bad, a, b):
    """Deceleration capacity (Bauer et al. 2006, phase-rectified signal
    averaging): anchor on every beat that is longer than the one before (by
    under 5 %, larger jumps are artifacts), average the RR around the anchors,
    DC = (X0 + X1 - X-1 - X-2) / 4 in ms. It measures how strongly the heart
    slows from beat to beat -- vagal modulation -- and is robust to artifacts
    and slow trends. Returns (dc, number of anchors)."""
    s = [0.0, 0.0, 0.0, 0.0]               # sums of X(-2), X(-1), X(0), X(1)
    n = 0
    for i in range(a + 2, b - 1):
        if not (rrc[i - 1] < rrc[i] < 1.05 * rrc[i - 1]):
            continue
        if bad[i - 2] or bad[i - 1] or bad[i] or bad[i + 1]:
            continue
        for k in range(4):
            s[k] += rrc[i - 2 + k]
        n += 1
    if n < 20:
        return None, n
    return (s[2] + s[3] - s[1] - s[0]) / (4 * n), n


def _session_rest(outdir, ses):
    rr_path = os.path.join(outdir, f"rr_{ses}.csv")
    acc_path = os.path.join(outdir, f"accel_{ses}.csv")
    beats = _cached(rr_path, _beats)
    act = _cached(acc_path, _activity) or {"t": [], "v": []}
    t, rr, gap = beats["t"], beats["rr"], beats["gap"]
    n = len(t)
    out = []
    if n < 100:
        return out
    rrc, bad = clean(rr, gap)
    have_acc = len(act["t"]) > 0
    at, av = act["t"], act["v"]
    import bisect
    nbins_need = 0.8 * (REST_WIN_S + SETTLE_S) / ACT_BIN_S

    def still(t0, t1):
        lo, hi = bisect.bisect_left(at, t0), bisect.bisect_left(at, t1)
        if hi - lo < nbins_need:
            return None                         # no accelerometer data there
        return max(av[lo:hi]) <= REST_G

    t0 = t[0]
    while t0 + REST_WIN_S <= t[-1]:
        a = bisect.bisect_left(t, t0)
        b = bisect.bisect_left(t, t0 + REST_WIN_S)
        st = still(t0 - SETTLE_S, t0 + REST_WIN_S) if have_acc else None
        ok = (st is not False and b - a >= REST_WIN_S * 0.3
              and not any(gap[a + 1:b])
              and t[b - 1] - t[a] >= 0.9 * REST_WIN_S)
        nb = sum(bad[a:b]) if ok else 0
        if ok and nb <= REST_MAX_BAD * (b - a):
            N = b - a
            mean = sum(rrc[a:b]) / N
            sdnn = (sum((v - mean) ** 2 for v in rrc[a:b]) / (N - 1)) ** 0.5
            d2 = sum((rrc[i] - rrc[i - 1]) ** 2 for i in range(a + 1, b))
            rmssd = (d2 / (N - 1)) ** 0.5
            dc, anchors = deceleration_capacity(rrc, bad, a, b)
            out.append({
                "t": round(t0 + REST_WIN_S / 2, 1), "ses": ses, "beats": N,
                "hr": round(60000 / mean, 2), "rmssd": round(rmssd, 2),
                "ln": round(math.log(rmssd), 4) if rmssd > 0 else None,
                "sdnn": round(sdnn, 2), "dc": None if dc is None else round(dc, 3),
                "anchors": anchors, "bad": round(nb / N, 4), "still": st,
            })
            t0 += REST_WIN_S
        else:
            t0 += REST_STEP_S
    return out


def rest_windows(outdir):
    """All resting windows of all sessions, oldest first (see above). Cached
    per session on the rr and accel files' size and mtime."""
    out = []
    for s in sorted(list_sessions(outdir), key=lambda d: d["id"]):
        ses = s["id"]
        keys = []
        for p in (f"rr_{ses}.csv", f"accel_{ses}.csv"):
            try:
                st = os.stat(os.path.join(outdir, p))
                keys.append((st.st_size, st.st_mtime))
            except OSError:
                keys.append(None)
        hit = _rest_cache.get(ses)
        if not hit or hit[0] != keys:
            hit = (keys, _session_rest(outdir, ses))
            _rest_cache[ses] = hit
        out.extend(hit[1])
    return out


# ---------- raw signal of a time window (the review page's ECG strip) ----------
# The ECG CSV of a long session is gigabytes, so a window is found by bisecting
# the file on a time column instead of reading it. rx_time (host arrival of the
# packet) only grows. The unix_time column is derived from the sample index,
# which in recordings made before the hub counted packets past the 16-bit seq
# wraps every 65536 packets (~65 min at 500 Hz), and jumps on a strap reboot;
# it is used only by the old files that have no rx_time.
#
# Sample clock: like the beat floor above, (arrival - sample index / fs) of a
# packet is only ever late, so its minimum over the packets around the window
# anchors the strap's sample clock to the host's: smooth inside a run, no BLE
# jitter. A run ends where the index jumps back without wrapping (strap reboot).

RAW_MAX_S = 200        # longest window served at once (s)
RAW_ANCHOR_S = 20      # packets this far either side of the window anchor the clock


def _line_time(line, col):
    try:
        return float(line.split(b",")[col])
    except (ValueError, IndexError):
        return None


def _seek(f, size, start, col, target):
    """Offset of a line start at or before the first row whose time >= target."""
    lo, hi = start, size
    while hi - lo > 65536:
        mid = (lo + hi) // 2
        f.seek(mid)
        f.readline()                       # torn line
        t = None
        while t is None:
            line = f.readline()
            if not line.endswith(b"\n"):
                break
            t = _line_time(line, col)
        if t is None or t >= target:
            hi = mid
        else:
            lo = mid
    if lo == start:
        return start
    f.seek(lo)
    f.readline()
    return f.tell()


def _read_window(path, col, a, b):
    """Rows (lists of str) with a <= time column <= b."""
    out = []
    try:
        f = open(path, "rb")
    except OSError:
        return out
    with f:
        size = os.fstat(f.fileno()).st_size
        f.readline()                       # header
        f.seek(_seek(f, size, f.tell(), col, a))
        for line in f:
            if not line.endswith(b"\n"):
                break
            t = _line_time(line, col)
            if t is None or t < a:
                continue
            if t > b:
                break
            out.append(line.decode("ascii", "replace").rstrip("\r\n").split(","))
    return out


def _header(path):
    try:
        with open(path) as f:
            return f.readline().strip().split(",")
    except OSError:
        return []


def _ecg_window(path, fs, a, b):
    """Samples of [a, b] as contiguous segments [{t, v}] on the strap's clock."""
    if "rx_time" not in _header(path):     # old file: unix_time is the sample clock
        rows = _read_window(path, 0, a, b)
        segs, prev = [], None
        for r in rows:
            try:
                t, i, v = float(r[0]), int(r[1]), int(r[2])
            except (ValueError, IndexError):
                continue
            if prev is None or i != prev + 1:
                segs.append({"t": round(t, 4), "v": []})
            segs[-1]["v"].append(v)
            prev = i
        return segs

    rows = _read_window(path, 3, a - RAW_ANCHOR_S, b + RAW_ANCHOR_S)
    packets = []                           # [rx, first index, values]
    for r in rows:
        try:
            i, v, rx = int(r[1]), int(r[2]), float(r[3])
        except (ValueError, IndexError):
            continue
        if packets and packets[-1][0] == rx and i == packets[-1][1] + len(packets[-1][2]):
            packets[-1][2].append(v)
        else:
            packets.append([rx, i, [v]])
    if not packets:
        return []
    lens = sorted(len(p[2]) for p in packets)
    wrap = 65536 * lens[len(lens) // 2]    # the index wraps every 65536 packets

    runs, cur, k = [], None, 0             # run: {"pk": [(rx, index, values)], "off": min}
    for rx, i, vals in packets:
        i += k
        if cur is not None:
            last_i, last_rx = cur["end"]
            if i < last_i:
                if abs((i + wrap - last_i) / fs - (rx - last_rx)) < 2:
                    k += wrap
                    i += wrap
                else:
                    cur = None             # restarted: a new run, index from 0
                    k = 0
        if cur is None:
            cur = {"pk": [], "off": math.inf}
            runs.append(cur)
        cur["pk"].append((i, vals))
        cur["end"] = (i + len(vals), rx)
        cur["off"] = min(cur["off"], rx - (i + len(vals) - 1) / fs)

    segs = []
    for run in runs:
        prev = None
        for i, vals in run["pk"]:
            for j, v in enumerate(vals):
                t = run["off"] + (i + j) / fs
                if t < a or t > b:
                    prev = None
                    continue
                if prev is None or i + j != prev + 1:
                    segs.append({"t": round(t, 4), "v": []})
                segs[-1]["v"].append(v)
                prev = i + j
    segs.sort(key=lambda s: s["t"])
    return segs


def raw_window(outdir, ses, a, b):
    """Raw ECG and accelerometer of [a, b] (unix s), at most RAW_MAX_S long."""
    if not SESSION_RE.match(ses):
        raise ValueError("bad session id")
    b = min(b, a + RAW_MAX_S)
    meta = {}
    try:
        with open(os.path.join(outdir, f"meta_{ses}.json")) as f:
            meta = json.load(f)
    except (OSError, ValueError):
        pass
    fs = meta.get("ecg_fs") or 250
    ecg_path = os.path.join(outdir, f"ecg_{ses}.csv")
    if not os.path.exists(ecg_path):
        raise FileNotFoundError(ses)
    acc = {"t": [], "x": [], "y": [], "z": []}
    for r in _read_window(os.path.join(outdir, f"accel_{ses}.csv"), 0, a - 1, b + 1):
        try:
            t, x, y, z = float(r[0]), int(r[1]), int(r[2]), int(r[3])
        except (ValueError, IndexError):
            continue
        acc["t"].append(round(t, 3))
        for key, v in (("x", x), ("y", y), ("z", z)):
            acc[key].append(round(v / ACC_G, 4))
    info = meta.get("ecg_info") or {}
    return {"a": a, "b": b, "fs": fs, "ecg": _ecg_window(ecg_path, fs, a, b), "acc": acc,
            "notched_hz": info.get("notched_hz", 0), "hp_comp": bool(info.get("hp_comp"))}


# ---------------------------------------------------------------------------
# Alternans results, user events and episode clips
#
# The alternans detector runs in the browser (static/alternans.js, the same code
# live and on saved recordings); its per-recording summary is cached here, in
# <outdir>/analysis/alternans_<session>.json, together with the size and mtime of
# the rr file it was made from and the detector's parameter key, so the page can
# tell whether it is still valid.
# ---------------------------------------------------------------------------
def _rr_stat(outdir, ses):
    try:
        st = os.stat(os.path.join(outdir, f"rr_{ses}.csv"))
    except OSError:
        return None
    return {"size": st.st_size, "mtime": round(st.st_mtime, 3)}


def alternans_get(outdir, ses):
    if not SESSION_RE.match(ses):
        raise ValueError("bad session id")
    cached = None
    try:
        with open(os.path.join(outdir, "analysis", f"alternans_{ses}.json")) as f:
            cached = json.load(f)
    except (OSError, ValueError):
        pass
    return {"cached": cached, "rr": _rr_stat(outdir, ses)}


def alternans_put(outdir, ses, data):
    if not SESSION_RE.match(ses) or not isinstance(data, dict):
        raise ValueError("bad session id")
    d = os.path.join(outdir, "analysis")
    os.makedirs(d, exist_ok=True)
    tmp = os.path.join(d, f".alternans_{ses}.json.tmp")
    with open(tmp, "w") as f:
        json.dump(data, f, separators=(",", ":"))
    os.replace(tmp, os.path.join(d, f"alternans_{ses}.json"))


def alternans_all(outdir):
    """Every session with its rr file stat and cached alternans summary (or None)."""
    out = []
    for s in list_sessions(outdir):
        out.append({"id": s["id"], "start": s.get("start"), "end": s.get("end"), "beats": s.get("beats"),
                    **alternans_get(outdir, s["id"])})
    return out


def events_get(outdir, ses):
    """User events of a session (Mark event, notes): events_<session>.jsonl, one JSON per line."""
    if not SESSION_RE.match(ses):
        raise ValueError("bad session id")
    out = []
    try:
        with open(os.path.join(outdir, f"events_{ses}.jsonl")) as f:
            for line in f:
                try:
                    out.append(json.loads(line))
                except ValueError:
                    pass
    except OSError:
        pass
    return out


def events_add(outdir, ses, ev):
    if not SESSION_RE.match(ses):
        raise ValueError("bad session id")
    ev = {"t": float(ev.get("t")), "kind": str(ev.get("kind", "note"))[:20], "note": str(ev.get("note", ""))[:2000]}
    with open(os.path.join(outdir, f"events_{ses}.jsonl"), "a") as f:
        f.write(json.dumps(ev) + "\n")
    return ev


CLIP_STREAMS = (("ecg", None), ("rr", 0), ("accel", 0), ("ectopy", 0), ("battery", 0), ("beat", 0))


def write_clip(outdir, ses, a, b, name, info=None):
    """Copy [a, b] (unix s) of every stream of a session into
    <outdir>/clips/<session>_<name>/ (same CSV formats and headers, plus meta.json
    with the session's meta and `info`). Returns the clip folder, or None if it exists."""
    if not SESSION_RE.match(ses) or not re.match(r"^[A-Za-z0-9_.-]{1,60}$", name):
        raise ValueError("bad session id or clip name")
    d = os.path.join(outdir, "clips", f"{ses}_{name}")
    if os.path.exists(d):
        return None
    os.makedirs(d)
    for stream, col in CLIP_STREAMS:
        src = os.path.join(outdir, f"{stream}_{ses}.csv")
        hdr = _header(src)
        if not hdr:
            continue
        if col is None:                    # ECG: by arrival time when the file has it
            col = 3 if "rx_time" in hdr else 0
        rows = _read_window(src, col, a, b + (1.0 if col == 3 else 0.0))
        with open(os.path.join(d, f"{stream}.csv"), "w") as f:
            f.write(",".join(hdr) + "\n")
            for r in rows:
                f.write(",".join(r) + "\n")
    meta = {}
    try:
        with open(os.path.join(outdir, f"meta_{ses}.json")) as f:
            meta = json.load(f)
    except (OSError, ValueError):
        pass
    with open(os.path.join(d, "meta.json"), "w") as f:
        json.dump({"session": ses, "a": a, "b": b, "clip": info or {}, "session_meta": meta}, f, indent=1)
    return d
