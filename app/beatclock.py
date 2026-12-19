"""Live beat times from RR notifications (0x2A37).

A heart-rate notification carries the RR intervals that ended since the last
one, but no time stamp. Straps send them on their own schedule (a Polar H9:
about once a second, 0, 1 or 2 RRs per packet), and the BLE stack delivers
them late and in bursts, so the arrival time is not the beat time: placing
beats at arrival puts them up to ~2 s off and even out of order.

The RRs themselves are exact and contiguous, so the beats lie on the strap's
clock at  t_k = offset + (sum of RRs up to beat k).  Every packet bounds the
offset from above (it cannot arrive before its last beat): offset <= arrival
- RR sum. Delays only push arrivals later, so the offset is the LOWEST of
these bounds over the recent packets -- the same floor the review page uses
(recordings._beats), here causal:

  - a packet below the floor lowers it at once (a better bound);
  - the floor follows the minimum of the last FLOOR_WIN s, so it may rise
    slowly (clock drift between strap and host) -- never more than RISE_MAX
    per packet, so the plot does not jump;
  - a packet more than GAP_S (plus the latency spread) above the floor means RRs went missing (contact
    lost, link drop, reconnect): the floor restarts there and the beat gets
    a gap mark;
  - STEP_N packets / STEP_S s in a row all more than STEP_RR x RR above the floor: a
    beat or two went missing (a strap that leaves out artifact beats): the
    floor steps up to their minimum, also with a gap mark. Packets that are
    only delayed are not all late: one of them comes in on time. "Late"
    scales with how much this strap's packets wander: a Polar H9 sends on a
    fixed 1 s tick, so its packets come 0-1.3 s after the beat, while a strap
    that notifies per beat is within ~50 ms.

Beat times are kept strictly increasing and never later than the arrival.
"""
from collections import deque

FLOOR_WIN = 30.0    # s of packets whose minimum offset is the floor
GAP_S = 2.5         # s above the floor: RRs are missing (at once)
STEP_N, STEP_S = 4, 8.0   # packets (and at least s) all late: a beat is missing
STEP_RR = 0.6       # "late": more than STEP_RR x RR + STEP_LAT x latency spread
STEP_LAT = 0.5
LAT_Q = 0.9         # latency spread: this quantile of the arrival delays in FLOOR_WIN
RISE_MAX = 0.005    # s the floor may rise per packet (drift: ~ppm, << this)


class BeatClock:
    def __init__(self):
        self.reset()

    def reset(self):
        self.cum = 0.0          # s, RR sum since the anchor
        self.floor = None       # s, estimated offset (beat time - cum)
        self.hist = deque()     # (arrival, offset) of the last FLOOR_WIN s
        self.recent = deque()   # (arrival, offset) since the last step check window
        self.last_bt = None
        self.gaps = 0

    def _spread(self):
        """How late packets typically arrive after their last beat (s)."""
        if self.floor is None or len(self.hist) < 5:
            return 0.0
        ex = sorted(o - self.floor for _, o in self.hist)
        return max(0.0, ex[int(LAT_Q * (len(ex) - 1))])

    def add(self, t_arr, rr_ms):
        """One notification: arrival time (s) and its RRs (ms, oldest first).
        Returns (beat times, gap flags), one per RR."""
        if not rr_ms:
            return [], []
        self.cum += sum(rr_ms) / 1000.0
        off = t_arr - self.cum
        gap = False
        lat = self._spread()
        if self.floor is None:
            self.floor = off
        elif off - self.floor > GAP_S + lat:
            # RRs missing: re-anchor on this packet
            self.floor = off
            self.hist.clear()
            gap = True
            self.recent.clear()
            self.gaps += 1
        self.recent.append((t_arr, off))
        while len(self.recent) > STEP_N and self.recent[1][0] <= t_arr - STEP_S:
            self.recent.popleft()
        lo_recent = min(o for _, o in self.recent)
        if (not gap and len(self.recent) >= STEP_N and t_arr - self.recent[0][0] >= STEP_S
                and lo_recent - self.floor > STEP_RR * rr_ms[-1] / 1000.0 + STEP_LAT * lat):
            self.floor = lo_recent
            self.hist.clear()
            gap = True
            self.gaps += 1
        if gap:
            self.recent.clear()
            self.recent.append((t_arr, off))
        self.hist.append((t_arr, off))
        while self.hist and self.hist[0][0] < t_arr - FLOOR_WIN:
            self.hist.popleft()
        lo = min(o for _, o in self.hist)
        if lo < self.floor:
            self.floor = lo
        elif not gap:
            self.floor = min(lo, self.floor + RISE_MAX)
        # beat times from the packet's RR sum
        times, flags = [], []
        c = self.cum - sum(rr_ms) / 1000.0
        for k, rr in enumerate(rr_ms):
            c += rr / 1000.0
            t = min(self.floor + c, t_arr)
            if self.last_bt is not None:
                # strictly increasing; a floor that just dropped squeezes, never reverses
                t = max(t, self.last_bt + 0.25 * rr / 1000.0)
            self.last_bt = t
            times.append(round(t, 3))
            flags.append(gap and k == 0)
        return times, flags
