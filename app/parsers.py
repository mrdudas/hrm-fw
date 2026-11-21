"""Pure byte-layout parsers for every stream.

These mirror the exact layouts used by the scripts in ~/hrm-fw/host/ so the app
and the reference tools stay consistent. Each function takes raw `bytes` and
returns a plain dict; no I/O, easy to unit test.
"""
import struct

from config import ECTOPY_TYPES


def parse_hr(b: bytes) -> dict:
    """Heart Rate Measurement, char 0x2A37.

    flags byte: bit0 = HR is uint16 (else uint8), bit1/2 = contact,
    bit3 = energy expended present, bit4 = RR intervals present.
    RR values are in 1/1024 s units -> convert to ms via /1024*1000.
    """
    b = bytes(b)
    f = b[0]
    i = 1
    if f & 1:
        hr = int.from_bytes(b[1:3], "little"); i = 3
    else:
        hr = b[1]; i = 2
    contact = ("n/a" if not f & 4 else ("yes" if f & 2 else "no"))
    if f & 8:                     # energy expended present, skip 2 bytes
        i += 2
    rr = []
    if f & 16:
        while i + 1 < len(b):
            rr.append(int.from_bytes(b[i:i + 2], "little") / 1024 * 1000)
            i += 2
    return {"flags": f, "hr": hr, "contact": contact, "rr": rr}


def parse_ecg_info(b: bytes) -> dict:
    """ECG stream info, char a1b20003 (read once on connect), little-endian:
    u16 sample_hz, u16 raw_batch, u8 sample_bytes, u8 fmt_ver
    [+ u16 acc_div: accel is read every acc_div ECG ticks -- 8-byte firmware]
    [+ u8 flags: bit0 stream is mains-notched in firmware, bit1 notch at 60 Hz
       (else 50 Hz), bit2 the stream is already compensated for the front-end
       high-pass in firmware -- 9-byte firmware]
    [+ u8 hp_comp: corner the firmware compensates, 0.1 Hz units (0 = not
       stated) -- 10-byte firmware]."""
    b = bytes(b)
    hz, batch, nbytes, ver = struct.unpack_from("<HHBB", b, 0)
    d = {"sample_hz": hz, "raw_batch": batch, "sample_bytes": nbytes, "fmt_ver": ver}
    if len(b) >= 8:
        d["acc_div"] = struct.unpack_from("<H", b, 6)[0]
    if len(b) >= 9:
        d["notched_hz"] = (60 if b[8] & 2 else 50) if b[8] & 1 else 0
        d["hp_comp"] = bool(b[8] & 4)
        d["hp_comp_hz"] = b[9] / 10 if d["hp_comp"] and len(b) >= 10 else 0
    return d


def parse_hp_cfg(b: bytes) -> dict:
    """Front-end high-pass compensation in the strap, char a1b20005 (read +
    write), little-endian: u8 flags (bit0 shelving compensation on, bit1 the
    second-stage high-pass on), u16 fc, u16 f0, u16 hpf -- corners in 0.1 Hz
    units: fc the compensated front-end corner (lower = less boost), f0 the
    shelf pole (<= fc), hpf the high-pass that re-centres the stream."""
    flags, fc, f0, hpf = struct.unpack_from("<BHHH", bytes(b), 0)
    return {"shelf": bool(flags & 1), "hpf": bool(flags & 2),
            "fc_hz": fc / 10, "f0_hz": f0 / 10, "hpf_hz": hpf / 10}


# the strap's compile-time defaults (src/main.c HP_COMP_FC_X10 etc.)
HP_CFG_DEFAULTS = {"shelf": True, "hpf": True, "fc_hz": 5.0, "f0_hz": 0.5, "hpf_hz": 0.5}
HP_CFG_RESET = 0x80     # flags bit7 in a write: back to the defaults (firmware that persists the setting)


def build_hp_cfg(d: dict) -> bytes:
    """Inverse of parse_hp_cfg (the strap clamps the corners to its own limits).
    reset=True: set the reset bit and send the defaults as well, so firmware
    from before the reset bit (which masks it off) ends up on the defaults too."""
    if d.get("reset"):
        d = {**HP_CFG_DEFAULTS, "reset": True}
    x10 = lambda v: max(0, min(65535, round(float(v) * 10)))
    flags = (1 if d.get("shelf") else 0) | (2 if d.get("hpf") else 0) | (HP_CFG_RESET if d.get("reset") else 0)
    return struct.pack("<BHHH", flags, x10(d["fc_hz"]), x10(d["f0_hz"]), x10(d["hpf_hz"]))


def parse_link(b: bytes) -> dict:
    """Link diagnostics, char a1b20004 (read), little-endian: u16 connection
    interval (1.25 ms units), u16 peripheral latency, u16 supervision timeout
    (10 ms units), u16 ATT MTU -- what the strap actually got from the central.
    What follows depends on the firmware and is told apart by the length:

    9 B:   + u8 conn_count (centrals connected right now)
    10 B:  + u8 owner of the raw ECG stream: 0 none, 1 this connection, 2 another
             (firmware where one host gets raw ECG, last subscriber wins)
    14 B:  + u16 VDD min, u16 VDD max in mV since the previous read
    15 B:  conn_count, then u32 adc_overrun (sample buffers the strap itself
           dropped because its processing lagged) and u16 ob_env (|ECG| envelope
           of the differential front end). No raw owner, no VDD: every
           subscribed host gets raw ECG. This is the current firmware."""
    b = bytes(b)
    iv, lat, tmo, mtu = struct.unpack_from("<HHHH", b, 0)
    d = {"interval_ms": iv * 1.25, "latency": lat, "timeout_ms": tmo * 10, "mtu": mtu}
    if len(b) >= 9:
        d["conn_count"] = b[8]
    if len(b) >= 15:
        d["adc_overrun"], d["ob_env"] = struct.unpack_from("<IH", b, 9)
    elif len(b) >= 10:
        d["raw_owner"] = {0: "none", 1: "mine", 2: "other"}.get(b[9], "other")
        if len(b) >= 14:
            # VDD extremes since the previous read of this char (the strap resets them
            # on every read): min = TX-burst dip, max = resting
            d["vdd_min_mv"], d["vdd_max_mv"] = struct.unpack_from("<HH", b, 10)
    return d


def parse_ecg(b: bytes):
    """Raw ECG, char a1b20002: uint16 seq/tag + N x 16-bit samples at the rate
    reported by a1b20003 (250 Hz on older firmware). Parsed as int16 so a slightly
    negative SAADC reading (sent as its uint16 two's complement) stays negative."""
    b = bytes(b)
    seq = struct.unpack_from("<H", b, 0)[0]
    samples = [struct.unpack_from("<h", b, i)[0] for i in range(2, len(b) - 1, 2)]
    return seq, samples


def parse_accel(b: bytes) -> dict:
    """Accelerometer, char a1b30002, ~25 Hz. Three layouts, told apart by length:

    legacy (8 B):        int16 x, y, z + uint16 step_count      (one sample)
    v1 (3 + 6n B):       uint8 n, n x (int16 x, y, z), uint16 step_count of the
                         last sample                             (n samples, oldest first)
    v2 (6 + 6n B):       v1 + uint16 ecg_seq + uint8 ecg_off: the ECG position
                         (packet seq, offset in it) of the LAST accel sample, so
                         accel can be placed on the ECG timebase exactly

    Returns {"samples": [(x, y, z), ...], "steps": int[, "ecg_seq", "ecg_off"]}.
    """
    b = bytes(b)
    if len(b) == 8:
        x, y, z, steps = struct.unpack_from("<hhhH", b, 0)
        return {"samples": [(x, y, z)], "steps": steps}
    n = b[0]
    v2 = len(b) == 6 + 6 * n
    if n == 0 or not (v2 or len(b) == 3 + 6 * n):
        raise ValueError(f"bad accel packet: {len(b)} B, n={n}")
    samples = [struct.unpack_from("<hhh", b, 1 + 6 * k) for k in range(n)]
    steps = struct.unpack_from("<H", b, 1 + 6 * n)[0]
    d = {"samples": samples, "steps": steps}
    if v2:
        d["ecg_seq"], d["ecg_off"] = struct.unpack_from("<HB", b, 3 + 6 * n)
    return d


def parse_beat(b: bytes) -> list:
    """Beats on the strap's own clock, char a1b20006 (notify + read), 8 B per
    record, little-endian, oldest first (the strap sends one per notify, live):
      u16 counter        +1 per accepted beat, wraps
      u32 r_sample_index the R peak's index in the strap's output-sample count
                         since boot (same epoch as the raw-ECG packets: seq *
                         raw_batch + offset), back-dated by the detector's
                         lag behind the streamed ECG (2 samples; firmware
                         before 41fcfc3: 25, i.e. 23 samples before the R)
      u16 rr_1024        the RR in 1/1024 s, the same value as on 0x2A37
    Returns [{"counter", "r_index", "rr_ms"}, ...]."""
    b = bytes(b)
    out = []
    for k in range(len(b) // 8):
        c, r, rr = struct.unpack_from("<HIH", b, 8 * k)
        out.append({"counter": c, "r_index": r, "rr_ms": rr * 1000.0 / 1024.0})
    return out


def parse_ectopy(b: bytes) -> dict:
    """Ectopy/extrasystole, char a1b40002 (14 B LE):

    u8 type, u8 flags, u16 coupling_ms, u16 pause_ms,
    u16 pvc_count, u16 pac_count, u16 artifact_count, u16 total_beats.
    burden% = 100 * (pvc + pac) / total.
    """
    b = bytes(b)
    t, fl, coup, pause, pvc, pac, art, tot = struct.unpack("<BBHHHHHH", b[:14])
    burden = (100.0 * (pvc + pac) / tot) if tot else 0.0
    return {
        "etype": t,
        "type_name": ECTOPY_TYPES.get(t, str(t)),
        "flags": fl,
        "coupling_ms": coup,
        "pause_ms": pause,
        "pvc": pvc,
        "pac": pac,
        "artifact": art,
        "total": tot,
        "burden_pct": round(burden, 2),
    }


def parse_battery(b: bytes) -> dict:
    """Battery Level, char 0x2A19: 1 byte percent."""
    b = bytes(b)
    return {"pct": b[0] if b else None}
