"""Central hub: fan events out to CSV + all WebSocket clients.

A single data source (BLE or demo) calls the typed publish_* methods from the
asyncio loop thread. The hub records to CSV synchronously and queues a JSON
string for the async broadcaster task, which sends to every connected client.
It also keeps the latest message per stream so a freshly (re)loaded page gets an
immediate snapshot instead of a blank dashboard.
"""
import asyncio
import json
import time
from collections import deque

from beatclock import BeatClock


class Hub:
    def __init__(self, recorder):
        self.recorder = recorder
        self.clients = set()          # set of web.WebSocketResponse
        self._queue = asyncio.Queue()
        self._snapshot = {}           # type -> last event dict (json-ready)
        self._status = {"type": "status", "state": "starting"}
        self.source = None            # data source; receives UI commands
        # ECG time anchor for reconstructing a continuous sample index/time axis
        self._ecg_seq0 = None
        self._ecg_t0 = None
        # the packet seq is 16 bits (wraps every ~65 min at 500 Hz): count packets
        # since seq0 without wrapping, so the CSV sample index only ever grows
        self._ecg_seq_prev = None     # last packet's seq (kept across reconnects)
        self._ecg_pkt = 0             # packets since seq0, unwrapped
        self.ecg_fs = 250             # set per connection from the a1b20003 info char
        self._ecg_last_seq = None
        self.ecg_duplicates = 0       # packets dropped as exact seq repeats
        self._ecg_batch = 20          # samples per ECG packet (a1b20003 raw_batch)
        self._acc_div = 10            # ECG ticks per accel sample (a1b20003 acc_div)
        # beat times from the RR sums (arrival time is up to ~2 s off, see beatclock)
        self._beatclock = BeatClock()
        # recent beats, to put an ectopy report on the beat it is about
        self._rr_beats = deque(maxlen=64)       # (beat time, rr ms) from 0x2A37
        self._strap_beats = deque(maxlen=64)    # (ecg_index, rr ms) from a1b20006
        self._strap_beat_at = 0.0               # arrival of the last a1b20006 beat
        self._ecto_pending = []                 # (arrival, event) waiting for their beats

    # ---- broadcaster ------------------------------------------------------
    async def broadcaster(self):
        while True:
            msg = await self._queue.get()
            if not self.clients:
                continue
            dead = []
            for ws in self.clients:
                try:
                    await ws.send_str(msg)
                except Exception:
                    dead.append(ws)
            for ws in dead:
                self.clients.discard(ws)

    def _emit(self, event: dict, snapshot_key: str | None = None):
        s = json.dumps(event)
        if snapshot_key:
            self._snapshot[snapshot_key] = s
        try:
            self._queue.put_nowait(s)
        except Exception:
            pass

    # ---- client lifecycle -------------------------------------------------
    def add_client(self, ws):
        self.clients.add(ws)

    def remove_client(self, ws):
        self.clients.discard(ws)

    def snapshot_messages(self):
        """JSON strings to send a newly connected client (status + last of each)."""
        out = [json.dumps(self._status)]
        for key in ("ecg_info", "hp_cfg", "devices", "battery", "rr", "accel", "ectopy", "link", "raw"):
            if key in self._snapshot:
                msg = self._snapshot[key]
                if key == "ectopy":      # an old event, not one happening now
                    msg = json.dumps({**json.loads(msg), "replay": True})
                out.append(msg)
        return out

    def command(self, msg: dict):
        """Client -> server control message (connect / disconnect / scan)."""
        if self.source is not None and hasattr(self.source, "command"):
            self.source.command(msg)

    # ---- typed publishers (called by the data source) --------------------
    def publish_status(self, state: str, detail: str = "", **extra):
        self._status = {"type": "status", "state": state, "detail": detail,
                        "t": time.time(), **extra}
        self._emit(self._status)

    def publish_devices(self, devices: list, scanning: bool):
        self._emit({"type": "devices", "devices": devices, "scanning": scanning,
                    "t": time.time()}, snapshot_key="devices")

    def publish_raw(self, state: str):
        """Raw-ECG ownership on a multi-host strap: mine / other / legacy."""
        self._emit({"type": "raw", "state": state, "t": time.time()}, snapshot_key="raw")

    def publish_link(self, link: dict):
        """Connection parameters as reported by the strap (a1b20004)."""
        self.recorder.add_link(link)
        self._emit({"type": "link", **link}, snapshot_key="link")

    def publish_hp_cfg(self, cfg: dict | None):
        """The strap's front-end high-pass compensation settings (a1b20005);
        None: not connected, or firmware without the characteristic."""
        if cfg is not None:
            self.recorder.add_hp_cfg(cfg)
        self._emit({"type": "hp_cfg", "available": cfg is not None, **(cfg or {})},
                   snapshot_key="hp_cfg")

    def set_ecg_fs(self, fs: int, info: dict | None = None):
        """ECG sample rate of the connected strap. A change restarts the ECG time base."""
        if fs != self.ecg_fs:
            self._ecg_seq0 = None
        info = info or {}
        self._ecg_batch = info.get("raw_batch") or self._ecg_batch
        self._acc_div = info.get("acc_div") or max(1, round(fs / 25))
        self._ecg_last_seq = None     # new connection: a seq repeat across it is not a duplicate
        self.ecg_fs = fs
        self.recorder.set_ecg_fs(fs, info)
        # tell the dashboard what the strap already did to the stream (mains notch,
        # front-end high-pass compensation), so it is not done a second time
        self._emit({"type": "ecg_info", "fs": fs, "notched_hz": info.get("notched_hz", 0),
                    "hp_comp": bool(info.get("hp_comp")), "hp_comp_hz": info.get("hp_comp_hz", 0)},
                   snapshot_key="ecg_info")

    def publish_ecg(self, seq: int, samples: list):
        # The strap can deliver the same packet twice (TX retry after -ENOMEM
        # re-notifies every connection, so with two hosts one gets a repeat).
        # Drop exact repeats before they reach the CSV or the dashboard.
        if seq == self._ecg_last_seq:
            self.ecg_duplicates += 1
            return
        self._ecg_last_seq = seq
        self._ecg_batch = len(samples) or self._ecg_batch
        t = time.time()
        if self._ecg_seq0 is None:
            self._ecg_seq0 = seq
            self._ecg_t0 = t
            self._ecg_pkt = 0
        else:
            # packets lost over a link drop longer than a wrap are not counted (the
            # CSV rx_time shows them); a strap reboot restarts seq at an arbitrary
            # point of this count
            self._ecg_pkt += (seq - self._ecg_seq_prev) & 0xFFFF
        self._ecg_seq_prev = seq
        base = self._ecg_pkt * len(samples)
        self.recorder.write_ecg(self._ecg_t0, base, samples, rx_time=t)
        self._emit({"type": "ecg", "t": t, "seq": seq, "fs": self.ecg_fs,
                    "base": base, "samples": samples})

    def publish_rr(self, hr, rr_list, contact="n/a"):
        t = time.time()
        self.recorder.write_rr(t, hr, rr_list)   # raw: arrival time (review rebuilds)
        bt, gap = self._beatclock.add(t, rr_list)
        msg = {"type": "rr", "t": t, "hr": hr,
               "rr": [round(x, 1) for x in rr_list], "bt": bt, "contact": contact}
        if any(gap):
            msg["gap"] = gap
        self._emit(msg, snapshot_key="rr")
        self._rr_beats.extend(zip(bt, rr_list))
        self._ecto_flush(t)

    def publish_accel_batch(self, samples, steps, ecg_seq=None, ecg_off=None):
        """Accel samples (oldest first, one every acc_div ECG ticks). With v2 packets
        (ecg_seq/ecg_off of the last sample) each sample also gets its ECG sample
        index in this hub's ECG index space, so it lands on the ECG timebase."""
        n, now = len(samples), time.time()
        last_idx = None
        if ecg_seq is not None and self._ecg_seq0 is not None:
            # ecg_seq is next to the latest ECG packet's seq: signed 16-bit difference
            d = ((ecg_seq - self._ecg_seq_prev + 0x8000) & 0xFFFF) - 0x8000
            last_idx = (self._ecg_pkt + d) * self._ecg_batch + ecg_off
        for k, (x, y, z) in enumerate(samples):
            back = (n - 1 - k) * self._acc_div          # ECG ticks before the last sample
            idx = last_idx - back if last_idx is not None else None
            self.publish_accel(x, y, z, steps, age=back / self.ecg_fs, ecg_index=idx, t_now=now)

    def publish_accel(self, x, y, z, steps, age=0.0, ecg_index=None, t_now=None):
        """`age`: seconds since the sample was taken (batched packets carry several).
        `ecg_index`: the sample's position in the ECG stream, if the strap reports it
        -- then its time is that ECG sample's (the strap's clock, as in the ECG CSV),
        not the packet's arrival."""
        if ecg_index is not None and self._ecg_t0 is not None:
            t = self._ecg_t0 + ecg_index / self.ecg_fs
        else:
            t = (t_now or time.time()) - age
        self.recorder.write_accel(t, x, y, z, steps, ecg_index)
        msg = {"type": "accel", "t": t, "x": x, "y": y, "z": z, "steps": steps}
        if ecg_index is not None:
            msg["ecg_index"] = ecg_index
        self._emit(msg, snapshot_key="accel")

    def publish_ectopy(self, d: dict):
        """The strap reports an early beat one beat late (it needs the pause) and
        the radio adds its delay, so the arrival is not when it happened. The CSV
        keeps the raw report (recordings.ecto_on_beats places it offline); live,
        the event waits for its beats and goes out with the beat's time ("t",
        "beat_t") and, with a1b20006, its ECG sample ("ecg_index")."""
        t = time.time()
        self.recorder.write_ectopy(t, d)
        self._ecto_pending.append((t, d))
        self._ecto_flush(t)

    ECTO_WAIT = 3.0          # s to wait for the beats of a report

    @staticmethod
    def _ecto_find(beats, c, p):
        """Index of the beat whose RR is the coupling and the next one's the pause
        (the latest one within 6 ms in all), or None. beats: [(pos, rr), ...].
        Only among the newest beats: the report comes right after the pause, so
        an older pair with the same RRs (a steady rhythm) is not it."""
        best, be = None, 6.0
        for k in range(max(1, len(beats) - 5), len(beats) - 1):
            err = abs(beats[k][1] - c) + abs(beats[k + 1][1] - p)
            if err <= be:
                best, be = k, err
        return best

    def _ecto_flush(self, now):
        keep = []
        rr_beats, strap = list(self._rr_beats), list(self._strap_beats)
        strap_live = now - self._strap_beat_at < 5.0
        for ta, d in self._ecto_pending:
            c, p = d["coupling_ms"], d["pause_ms"]
            k = self._ecto_find(rr_beats, c, p)
            j = self._ecto_find(strap, c, p) if strap_live else None
            ready = k is not None and (j is not None or not strap_live)
            if not ready and now - ta < self.ECTO_WAIT and d.get("type_name") != "NONE":
                keep.append((ta, d))
                continue
            beat_t = rr_beats[k][0] if k is not None else None
            event = {"type": "ectopy", "t": beat_t if beat_t is not None else ta,
                     "rx_t": ta, "beat_t": beat_t, "matched": k is not None, **d}
            if j is not None:
                event["ecg_index"] = strap[j][0]
            self._emit(event, snapshot_key="ectopy")
        self._ecto_pending = keep

    def beat_ecg_index(self, r_index: int):
        """A strap-clock beat (a1b20006 r_sample_index, 32-bit, since the strap's
        boot) in this hub's ECG sample_index space, or None when there is no ECG
        in this connection to tie it to. The ECG seq is the strap's packet
        number mod 65536; the unwrapped packet number of the latest ECG packet
        is the one with that seq nearest to the beat's packet (a live beat is a
        few packets from it; anything within +-32768 packets, ~30 min, works)."""
        if self._ecg_seq0 is None or self._ecg_last_seq is None:
            return None
        B = self._ecg_batch
        p = r_index // B                                       # the beat's strap packet
        latest = p + ((((self._ecg_seq_prev - p) & 0xFFFF) + 0x8000) & 0xFFFF) - 0x8000
        return r_index - (latest - self._ecg_pkt) * B

    def publish_beats(self, beats: list):
        """Beats from a1b20006: recorded with their strap-clock time (beat_<session>.csv)."""
        t = time.time()
        live = []
        for d in beats:
            d["ecg_index"] = self.beat_ecg_index(d["r_index"])
            self.recorder.write_beat(t, d, self._ecg_t0)
            if d["ecg_index"] is not None:
                live.append({"ecg_index": d["ecg_index"], "rr": round(d["rr_ms"], 1)})
                self._strap_beats.append((d["ecg_index"], d["rr_ms"]))
                self._strap_beat_at = t
        # to the browser too: the live ECG strip puts its beat dots on these
        if live:
            self._emit({"type": "beats", "t": t, "beats": live})
        self._ecto_flush(t)

    def publish_battery(self, pct):
        t = time.time()
        self.recorder.write_battery(t, pct)
        self._emit({"type": "battery", "t": t, "pct": pct},
                   snapshot_key="battery")
