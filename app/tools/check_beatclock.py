#!/usr/bin/env python3
"""Replay rr_<session>.csv through the live BeatClock (beatclock.py) and compare
its beat times with plain arrival times and with the review page's offline
reconstruction (recordings._beats, which may look ahead).

  python tools/check_beatclock.py recordings/rr_20261217_115944.csv [...]

spacing-RR: |time between two beats - their RR|, ms -- 0 when the beats sit on
the strap's own clock. nonmono: beats placed at or before the previous one.
"""
import csv
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import recordings  # noqa: E402
from beatclock import BeatClock  # noqa: E402


def packets(path):
    pk = []
    with open(path, newline="") as fh:
        for r in csv.reader(fh):
            try:
                t, rr = float(r[0]), float(r[2])
            except (ValueError, IndexError):
                continue
            if pk and pk[-1][0] == t:
                pk[-1][1].append(rr)
            else:
                pk.append((t, [rr]))
    return pk


def stats(ts, rr):
    nm = sum(1 for i in range(1, len(ts)) if ts[i] <= ts[i - 1])
    x = sorted(abs((ts[i] - ts[i - 1]) * 1000 - rr[i]) for i in range(1, len(ts)))
    q = lambda p: x[int(p * (len(x) - 1))] if x else float("nan")
    return f"nonmono {nm:4d}  spacing-RR p50 {q(.5):5.0f}  p90 {q(.9):5.0f}  p99 {q(.99):5.0f} ms"


def main(paths):
    for path in paths:
        pk = packets(path)
        if len(pk) < 10:
            continue
        bc, live, arr = BeatClock(), [], []
        for t, rrs in pk:
            live += bc.add(t, rrs)[0]
            ts = [t] * len(rrs)
            for k in range(len(rrs) - 2, -1, -1):
                ts[k] = ts[k + 1] - rrs[k + 1] / 1000
            arr += ts
        off = recordings._beats(path)
        print(f"{os.path.basename(path)}: {len(live)} beats, {len(pk)} packets")
        print(f"  arrival time : {stats(arr, off['rr'])}")
        print(f"  BeatClock    : {stats(live, off['rr'])}  gaps {bc.gaps}")
        print(f"  offline      : {stats(off['t'], off['rr'])}  gaps {sum(1 for g in off['gap'] if g)}")


if __name__ == "__main__":
    main(sys.argv[1:])
