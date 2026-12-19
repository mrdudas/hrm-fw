/* /dynamics#s=<session>[&a=&b=]: nonlinear dynamics of a saved recording's R-R series (dynamics.js,
 * in a Web Worker): sliding-window lanes over the whole recording, the matrix profile, and a detailed
 * analysis of a selected period. Respiration and movement are derived from the chest accelerometer. */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const C = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
  const COL = { text: C("--muted"), grid: C("--grid"), fg: C("--text"), ecg: C("--ecg"), hr: C("--hr"), y: C("--y"), x: C("--x"), z: C("--z") };
  const P = { red: "#ff5470", orange: "#ffb454", blue: "#5aa2ff", green: "#4bd1a0", violet: "#c792ea", grey: "#6b7480", yellow: "#f2cc60" };
  const FONT = "11px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
  const pad = (n) => String(n).padStart(2, "0");
  const clock = (t) => { const d = new Date(t * 1000); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
  const dur = (s) => (s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min` : s >= 60 ? `${Math.floor(s / 60)} min ${Math.round(s % 60)} s` : `${Math.round(s)} s`);
  const f = (v, d = 2) => (v == null || v !== v ? "–" : (+v).toFixed(d));
  const item = (k, v, tip, cls) => `<div class="rv-stat" title="${tip || ""}"><span>${k}</span><b class="${cls || ""}">${v}</b></div>`;
  const SEL_MAX = 1500;            // beats analysed in detail (the middle of a longer period)

  let sesId = null, ses = null, S = null, roll = null, mp = null, sel = null, lanes = [], selRes = {};

  // ---------- workers: one per job, only the newest answer counts ----------
  const workers = {};
  function job(kind, msg, onMsg) {
    let w = workers[kind];
    if (!w) { w = workers[kind] = new Worker("/static/dynamics_worker.js"); w.seq = 0; w.onmessage = (e) => { if (e.data.id === w.seq && w.cb) w.cb(e.data); }; }
    w.cb = onMsg;
    w.postMessage({ ...msg, kind, id: ++w.seq });
  }

  // ---------- data ----------
  function ectoMask(beats, ecto, types) {
    const t = beats.t, m = new Uint8Array(t.length);
    for (const e of ecto || []) {
      if (!types.includes(e[1])) continue;
      const want = e[0];                        // the beat itself (recordings.ecto_on_beats)
      let lo = 0, hi = t.length;
      while (lo < hi) { const k = (lo + hi) >> 1; if (t[k] < want - 0.6) lo = k + 1; else hi = k; }
      let best = -1, bd = 0.6;
      for (let k = lo; k < t.length && t[k] <= want + 0.6; k++) { const d = Math.abs(t[k] - want); if (d < bd) { bd = d; best = k; } }
      if (best >= 0) m[best] = 1;
    }
    return m;
  }
  function buildSeries(kind) {
    const b = ses.beats, n = b.t.length, gap = Uint8Array.from(b.gap, (g) => (g ? 1 : 0));
    const cl = HRV.clean(b.rr, gap);
    let rr, bad;
    if (kind === "raw") {
      rr = Float64Array.from(b.rr, (v) => Math.min(2500, Math.max(250, v)));
      bad = Uint8Array.from(b.rr, (v) => (v >= 250 && v <= 2500 ? 0 : 1));
    } else {
      const alt = Alternans.detect(b, ses.ectopy);
      if (kind === "cl") {
        const am = Alternans.hrvMask(alt); bad = cl.bad.slice();
        for (let i = 0; i < n; i++) if (am[i]) bad[i] = 1;
        rr = Float64Array.from(cl.rrc, (v, i) => (bad[i] ? cl.med[i] : b.rr[i]));
      } else {
        const keep = Uint8Array.from(alt.label, (v) => (v ? 1 : 0)), ep = ectoMask(b, ses.ectopy, ["PAC", "PVC"]);
        for (let i = 0; i < n; i++) if (ep[i] || (i > 0 && ep[i - 1])) keep[i] = 1;
        const fr = HRV.cleanReal(cl, b.rr, keep, null, b.gap);
        rr = fr.rrc; bad = fr.bad;
      }
    }
    return { t: Float64Array.from(b.t), rr: Float64Array.from(rr), bad, gap, lost: Int32Array.from(b.gap, (g) => g || 0), kind };
  }

  // respiration (chest wall motion: the accelerometer's dominant slow direction) and movement, per beat
  function accelSignals(acc, bt) {
    const n = acc.t.length;
    if (n < 200) return null;
    const ma = (a, w) => {                         // centred moving average
      const p = new Float64Array(n + 1); for (let i = 0; i < n; i++) p[i + 1] = p[i] + a[i];
      const h = w >> 1, o = new Float64Array(n);
      for (let i = 0; i < n; i++) { const lo = Math.max(0, i - h), hi = Math.min(n, i + h + 1); o[i] = (p[hi] - p[lo]) / (hi - lo); }
      return o;
    };
    // breathing at rest / in sleep is 0.1 .. 0.5 Hz: high-pass by a 15-s mean, low-pass by a 1-s mean (5 Hz samples)
    const band = (a) => { const s = ma(a, 75); const hp = Float64Array.from(a, (v, i) => v - s[i]); return ma(hp, 5); };
    const bx = band(acc.x), by = band(acc.y), bz = band(acc.z), resp = new Float64Array(n);
    let prev = null;
    for (let s0 = 0; s0 < n; s0 += 150) {           // 30-s blocks: first principal direction, sign kept continuous
      const s1 = Math.min(n, s0 + 150), Cm = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
      for (let i = s0; i < s1; i++) { const v = [bx[i], by[i], bz[i]]; for (let a = 0; a < 3; a++) for (let c = 0; c < 3; c++) Cm[a][c] += v[a] * v[c]; }
      let v = prev ? prev.slice() : [1, 1, 1];
      for (let it = 0; it < 30; it++) { const w = Cm.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]); const nn = Math.hypot(...w) || 1; v = w.map((q) => q / nn); }
      if (prev && v[0] * prev[0] + v[1] * prev[1] + v[2] * prev[2] < 0) v = v.map((q) => -q);
      prev = v;
      for (let i = s0; i < s1; i++) resp[i] = v[0] * bx[i] + v[1] * by[i] + v[2] * bz[i];
    }
    // movement swamps the breathing: clip at 4 robust SDs (median absolute deviation)
    const absd = Array.from(resp, Math.abs).sort((p, q) => p - q), sc = 1.4826 * absd[absd.length >> 1] || 1;
    for (let i = 0; i < n; i++) resp[i] = Math.max(-4, Math.min(4, resp[i] / sc));
    const mag = Float64Array.from(acc.x, (x, i) => Math.hypot(x, acc.y[i], acc.z[i])), ms = ma(mag, 40);
    const hp2 = Float64Array.from(mag, (v, i) => (v - ms[i]) ** 2), mv = ma(hp2, 20);
    const R = new Float64Array(bt.length).fill(NaN), M = new Float64Array(bt.length).fill(NaN);
    let j = 0;
    for (let i = 0; i < bt.length; i++) {
      while (j + 1 < n && acc.t[j + 1] <= bt[i]) j++;
      if (j + 1 >= n || acc.t[j] > bt[i] || acc.t[j + 1] - acc.t[j] > 0.5) continue;
      const q = (bt[i] - acc.t[j]) / (acc.t[j + 1] - acc.t[j]);
      R[i] = resp[j] + q * (resp[j + 1] - resp[j]);
      M[i] = Math.sqrt(mv[j] + q * (mv[j + 1] - mv[j]));
    }
    // short holes (a few beats, e.g. a lost accelerometer packet) are interpolated
    const fill = (A) => {
      for (let i = 0; i < A.length;) {
        if (A[i] === A[i]) { i++; continue; }
        let j = i; while (j < A.length && A[j] !== A[j]) j++;
        if (i > 0 && j < A.length && j - i <= 5) for (let k = i; k < j; k++) A[k] = A[i - 1] + (A[j] - A[i - 1]) * (k - i + 1) / (j - i + 1);
        i = j;
      }
    };
    fill(R); fill(M);
    return { resp: R, move: M };
  }

  async function sessions() {
    const list = await (await fetch("/api/sessions")).json();
    $("d-ses").innerHTML = list.map((s) => `<option value="${s.id}">${s.id.replace(/^(\d{4})(\d\d)(\d\d)_(\d\d)(\d\d).*/, "$1-$2-$3 $4:$5")}${s.beats ? ` · ${s.beats} beats` : ""}</option>`).join("");
    const h = new URLSearchParams(location.hash.slice(1));
    if (h.get("s")) $("d-ses").value = h.get("s");
  }
  const opts = () => ({ W: Math.max(150, +$("d-w").value || 300), S: Math.max(5, +$("d-s").value || 30), E: Math.min(8, Math.max(2, +$("d-e").value || 3)),
                        m: Math.max(8, +$("d-m").value || 30), maxBad: Math.max(0, +$("d-bad").value || 5) });

  async function load() {
    sesId = $("d-ses").value;
    const h = new URLSearchParams(location.hash.slice(1));
    const ha = +h.get("a"), hb = +h.get("b");
    history.replaceState(null, "", `#s=${sesId}` + (hb > ha ? `&a=${ha}&b=${hb}` : ""));
    $("d-review").href = `/review#s=${sesId}`;
    $("d-info").textContent = "loading the recording…";
    ses = await (await fetch(`/api/sessions/${sesId}`)).json();
    if (!ses.beats.t.length) { $("d-info").textContent = "no beats in this recording"; return; }
    let acc = null;
    try { const r = await fetch(`/api/sessions/${sesId}/accel`); if (r.ok) acc = await r.json(); } catch (e) { acc = null; }
    ses.acc = acc && acc.t.length ? accelSignals(acc, ses.beats.t) : null;
    analyse(hb > ha ? [ha, hb] : null);
  }

  function analyse(range) {
    const o = opts();
    S = buildSeries($("d-series").value);
    S.resp = ses.acc ? ses.acc.resp : null; S.move = ses.acc ? ses.acc.move : null;
    const n = S.t.length;
    const nBad = S.bad.reduce((s, v) => s + v, 0);
    $("d-info").textContent = `${n} beats · ${dur(S.t[n - 1] - S.t[0])} · ${(100 * nBad / n).toFixed(1)} % replaced · ` +
      (S.resp ? "respiration + movement from the accelerometer" : "no accelerometer: one-variable methods only");
    roll = null; mp = null;
    drawLanes();
    $("d-prog").textContent = "sliding windows… 0 %";
    const t0 = performance.now();
    job("rolling", { t: S.t, rr: S.rr, bad: S.bad, gap: S.gap, lost: S.lost, resp: S.resp, move: S.move, o }, (m) => {
      if (m.error) { $("d-prog").textContent = "error: " + m.error; return; }
      roll = m.res; updateLanes();
      if (m.part) { $("d-prog").textContent = `sliding windows… ${Math.round(100 * m.frac)} %`; return; }
      $("d-prog").textContent = `windows in ${((performance.now() - t0) / 1000).toFixed(1)} s · matrix profile…`;
      runMP(o);
    });
    const a = range ? lower(S.t, range[0]) : 0, b = range ? Math.min(n, lower(S.t, range[1])) : n;
    select(a, b);
  }

  function runMP(o) {
    const n = S.rr.length, m = o.m, valid = new Uint8Array(Math.max(0, n - m + 1));
    const pb = new Int32Array(n + 1), pg = new Int32Array(n + 1);
    for (let i = 0; i < n; i++) { pb[i + 1] = pb[i] + S.bad[i]; pg[i + 1] = pg[i] + S.gap[i]; }
    for (let i = 0; i < valid.length; i++) valid[i] = pb[i + m] - pb[i] === 0 && pg[i + m] - pg[i + 1] === 0 ? 1 : 0;
    const t0 = performance.now();
    job("mp", { rr: S.rr, valid, m }, (r) => {
      if (r.error) { $("d-prog").textContent = "matrix profile: " + r.error; return; }
      if (r.frac != null && !r.res) { $("d-prog").textContent = `matrix profile… ${Math.round(100 * r.frac)} %`; return; }
      mp = r.res;
      $("d-prog").textContent = mp ? `matrix profile in ${((performance.now() - t0) / 1000).toFixed(1)} s` : "";
      updateLanes(); if (sel) plotMP();
    });
  }
  const lower = (t, x) => { let lo = 0, hi = t.length; while (lo < hi) { const k = (lo + hi) >> 1; if (t[k] < x) lo = k + 1; else hi = k; } return lo; };

  // ---------- lanes ----------
  const LANES = [
    { key: "rr", label: "R-R ms", h: 140, beat: true, ser: [["rr", COL.ecg, "R-R"]] },
    { key: "resp", label: "resp (robust z)", h: 90, beat: true, ser: [["resp", P.blue, "respiration"]], need: "resp" },
    { key: "move", label: "move g", h: 70, beat: true, ser: [["move", P.violet, "movement"]], need: "resp" },
    { key: "lambda", label: "HVG λ", h: 100, ser: [["lambda", P.orange, "HVG λ"]], ref: [[Math.log(1.5), "ln 3/2: i.i.d. noise"]] },
    { key: "ord", label: "C · ΔC", h: 100, ser: [["C", P.green, "complexity C"], ["dC", P.yellow, "C above noise"]], ref: [[0, ""]] },
    { key: "forb", label: "forbidden z", h: 90, ser: [["forbZ", P.red, "forbidden patterns vs shuffled (z)"]], ref: [[0, ""], [3, "3"]] },
    { key: "ent", label: "DispEn", h: 90, ser: [["dispEn", P.blue, "dispersion entropy"]] },
    { key: "ci", label: "RCMSE CI", h: 90, ser: [["ci", P.violet, "RCMSE complexity index (scales 1–5)"]] },
    { key: "K", label: "0–1 K", h: 90, ser: [["K", P.red, "0–1 test K"]], ref: [[0.5, ""]], range: [0, 1.05] },
    { key: "fc", label: "forecast ρ", h: 100, ser: [["rho", COL.ecg, "simplex ρ (next beat)"], ["nl", P.orange, "S-map gain (θ 2 − 0)"]], ref: [[0, ""]] },
    { key: "ccm", label: "CCM ρ", h: 100, ser: [["ccmRtoR", P.blue, "RR xmap resp (resp → RR)"], ["ccmRRtoResp", P.grey, "resp xmap RR (RR → resp)"]], need: "resp" },
    { key: "dcor", label: "dCor", h: 90, ser: [["dcorResp", P.blue, "dCor RR–resp"], ["dcorMove", P.violet, "dCor RR–move"]], need: "resp", range: [0, 1] },
    { key: "mp", label: "matrix profile", h: 100, beat: true, ser: [["mp", P.yellow, "matrix profile (motif distance)"]] },
  ];
  const axis = (o = {}) => ({ stroke: COL.text, font: FONT, ticks: { show: false }, grid: { stroke: COL.grid, width: 1 }, ...o });
  function laneData(L) {
    if (L.beat) {
      const t = Array.from(S.t);
      if (L.key === "rr") return [t, Array.from(S.rr, (v, i) => (S.bad[i] || S.gap[i] ? null : v))];
      // break the line across lost beats and pauses in the recording
      const brk = (i) => S.gap[i] || (i > 0 && S.t[i] - S.t[i - 1] > 5);
      if (L.key === "resp") return [t, Array.from(S.resp, (v, i) => (v === v && !brk(i) ? v : null))];
      if (L.key === "move") return [t, Array.from(S.move, (v, i) => (v === v && !brk(i) ? v : null))];
      if (L.key === "mp") {
        const y = new Array(t.length).fill(null);
        if (mp) { const h = mp.m >> 1; mp.mp.forEach((v, i) => { if (i + h < y.length) y[i + h] = v; }); }
        return [t, y];
      }
    }
    if (!roll) return [[S.t[0], S.t[S.t.length - 1]], ...L.ser.map(() => [null, null])];
    return [roll.t, ...L.ser.map(([k]) => roll[k])];
  }
  function shadeSel(u) {
    if (!sel) return;
    const ctx = u.ctx, x0 = u.scales.x.min, x1 = u.scales.x.max, a = S.t[sel[0]], b = S.t[sel[1] - 1];
    if (b < x0 || a > x1) return;
    const p = u.valToPos(Math.max(x0, a), "x", true), q = u.valToPos(Math.min(x1, b), "x", true);
    ctx.save(); ctx.fillStyle = "rgba(90,162,255,0.10)"; ctx.fillRect(p, u.bbox.top, Math.max(1, q - p), u.bbox.height); ctx.restore();
  }
  function refLines(L) {
    return (u) => {
      if (!L.ref) return;
      const ctx = u.ctx; ctx.save(); ctx.strokeStyle = "rgba(230,237,243,0.35)"; ctx.setLineDash([4, 4]); ctx.fillStyle = COL.text; ctx.font = FONT.replace("11px", `${11 * devicePixelRatio}px`);
      for (const [y, lab] of L.ref) {
        const py = u.valToPos(y, "y", true);
        if (py < u.bbox.top || py > u.bbox.top + u.bbox.height) continue;
        ctx.beginPath(); ctx.moveTo(u.bbox.left, py); ctx.lineTo(u.bbox.left + u.bbox.width, py); ctx.stroke();
        if (lab) { ctx.textAlign = "right"; ctx.fillText(lab, u.bbox.left + u.bbox.width - 4, py - 3); }
      }
      ctx.restore();
    };
  }
  function drawLanes() {
    for (const u of lanes) u.u.destroy();
    lanes = [];
    const box = $("d-lanes"); box.innerHTML = "";
    const width = box.clientWidth || 900, xr = [S.t[0], S.t[S.t.length - 1]];
    const keys = [];
    for (const L of LANES) {
      if (L.need === "resp" && !S.resp) continue;
      const el = document.createElement("div"); el.className = "rv-lane"; box.appendChild(el);
      const last = L === LANES[LANES.length - 1];
      const u = new uPlot({
        width, height: L.h + (last ? 30 : 0), legend: { show: false }, pxAlign: 0, padding: [6, 8, 0, 0],
        cursor: { y: false, points: { show: false }, drag: { x: true, y: false, setScale: false }, sync: { key: "dyn" } },
        scales: { x: { time: true, range: () => xr }, y: L.range ? { auto: false, range: () => L.range } : { auto: true } },
        axes: [axis({ show: last, space: 90, size: last ? 30 : 0 }), axis({ label: L.label, size: 56 })],
        series: [{}, ...L.ser.map(([, c]) => ({ stroke: c, width: L.beat ? 1 : 1.6, points: { show: false }, spanGaps: false }))],
        hooks: {
          drawClear: [shadeSel], draw: [refLines(L)],
          setSelect: [(uu) => {
            if (uu.select.width < 4) return;
            const a = uu.posToVal(uu.select.left, "x"), b = uu.posToVal(uu.select.left + uu.select.width, "x");
            uu.setSelect({ left: 0, width: 0 }, false);
            select(lower(S.t, a), Math.min(S.t.length, lower(S.t, b)));
          }],
        },
      }, laneData(L), el);
      u.over.addEventListener("dblclick", () => select(0, S.t.length));
      lanes.push({ L, u });
      keys.push(...L.ser.map(([, c, name]) => `<span class="rv-key"><i style="background:${c}"></i>${name}</span>`));
    }
    $("d-key").innerHTML = keys.join("");
  }
  function updateLanes() { for (const { L, u } of lanes) if (!L.beat || L.key === "mp") u.setData(laneData(L)); }
  function redrawLanes() { for (const { u } of lanes) u.redraw(false); }

  // ---------- the selected period ----------
  function select(a, b) {
    if (b - a < 150) { $("d-selinfo").textContent = "select at least 150 beats"; return; }
    sel = [a, b];
    redrawLanes();
    const ta = S.t[a], tb = S.t[b - 1];
    history.replaceState(null, "", `#s=${sesId}&a=${Math.floor(ta)}&b=${Math.ceil(tb)}`);
    let i0 = a, i1 = b;
    if (b - a > SEL_MAX) { i0 = a + Math.floor((b - a - SEL_MAX) / 2); i1 = i0 + SEL_MAX; }
    const rr = S.rr.slice(i0, i1);
    let nb = 0, ng = 0; for (let i = i0; i < i1; i++) { nb += S.bad[i]; if (i > i0 && S.gap[i]) ng++; }
    // the accelerometer drops out with the link: up to 5 % missing is interpolated (and said so)
    let interp = 0;
    const okv = (v) => {
      if (!v) return null;
      const s = v.slice(i0, i1); let miss = 0; for (const q of s) if (q !== q) miss++;
      if (miss > 0.05 * s.length) return null;
      for (let i = 0; i < s.length;) {
        if (s[i] === s[i]) { i++; continue; }
        let j = i; while (j < s.length && s[j] !== s[j]) j++;
        const a0 = i > 0 ? s[i - 1] : j < s.length ? s[j] : 0, a1 = j < s.length ? s[j] : a0;
        for (let k = i; k < j; k++) s[k] = a0 + (a1 - a0) * (k - i + 1) / (j - i + 1);
        i = j;
      }
      interp = Math.max(interp, miss);
      return s;
    };
    const resp = okv(S.resp), move = resp ? okv(S.move) : null;
    selRes = { i0, i1, meanRR: Dyn.mean(rr), noResp: !resp };
    $("d-selinfo").innerHTML = `${clock(ta)} – ${clock(tb)} · ${dur(tb - ta)} · ${b - a} beats` +
      (i1 - i0 < b - a ? ` (the middle ${i1 - i0} analysed)` : "") + ` · ${(100 * nb / (i1 - i0)).toFixed(1)} % replaced` +
      (ng ? ` · ⚠ ${ng} break${ng > 1 ? "s" : ""} joined` : "") + (S.resp && !resp ? " · accelerometer missing for > 5 % of the beats here: one-variable methods only" : "") +
      (resp && interp ? ` · ${(100 * interp / (i1 - i0)).toFixed(1)} % of respiration / movement interpolated (link drops)` : "") +
      ` · <a href="/review#s=${sesId}&a=${Math.floor(ta)}&b=${Math.ceil(tb)}">open on Recordings</a>`;
    clearPlots();
    if (!resp) for (const id of ["p-ccm", "p-dep", "p-pcmci"]) message($(id), S.resp ? "accelerometer incomplete in this period" : "needs the accelerometer");
    stats();
    plotCE();
    plotMP();
    const o = opts();
    job("sel", { rr, resp, move, o: { E: o.E, dmdDelays: 16, dmdRank: 10 } }, (m) => {
      if (m.error) { $("d-note").textContent = "error: " + m.error; return; }
      if (m.done) return;
      selRes[m.name] = m.res;
      if (m.res && m.res.error) { console.warn(m.name, m.res.error); return; }
      ({ hvg: plotHVG, ordinal: plotOrd, rcmse: plotMSE, zeroOne: plot01, simplex: plotFC, predict: plotPred, dmd: plotDMD, topology: plotTDA,
         ccm: plotCCM, dependence: plotDep, pcmci: plotPCMCI, sindy: showSindy, dispEn: () => {} }[m.name] || (() => {}))(m.res);
      if (m.name === "ordinal") plotCE();
      stats();
    });
  }

  function verdictHVG(l) { return l == null ? "" : l < Math.log(1.5) - 0.03 ? "chaotic-like" : l > Math.log(1.5) + 0.03 ? "correlated noise" : "≈ random"; }
  function stats() {
    const r = selRes, h = r.hvg, o = r.ordinal, d = r.dispEn, ms = r.rcmse, z = r.zeroOne, s = r.simplex, p = r.predict, dm = r.dmd, tp = r.topology, cc = r.ccm, pc = r.pcmci;
    const okr = (q) => q && !q.error;
    const dmdTop = okr(dm) && dm.rr ? dm.rr.eig.filter((e) => e.im > 1e-9).sort((a, b) => b.mod - a.mod)[0] : null;
    const ccmEnd = okr(cc) ? cc.pairs.map((q) => q.curve[q.curve.length - 1].rho) : null;
    const nLinks = okr(pc) ? pc.links.filter((l) => l.sig && l.from !== l.to).length : null;
    const hz = (fc) => fc / (r.meanRR / 1000);
    $("d-stats").innerHTML = [
      item("HVG λ", okr(h) ? `${f(h.lambda, 3)} <small>${verdictHVG(h.lambda)}</small>` : "…", "ln 3/2 = 0.405 for i.i.d. noise; below: chaotic, above: correlated noise. Surrogate (IAAFT) mean: " + (okr(h) ? f(Dyn.mean(h.sur), 3) : "–")),
      item("H · C", okr(o) ? `${f(o.H, 3)} · ${f(o.C, 3)} <small>ΔC ${o.dC >= 0 ? "+" : ""}${f(o.dC, 3)}</small>` : "…", "permutation entropy (1 = random) · statistical complexity · complexity above the correlated-noise curve"),
      item("forbidden patterns", okr(o) ? `${o.missing} <small>shuffled ${f(o.surMissing, 1)} · IAAFT ${f(o.iaaftMissing, 1)}</small>` : "…", "orderings of 5 beats that never occur, against shuffled / IAAFT surrogates of the same length"),
      item("DispEn", okr(d) ? `${f(d.m2, 3)} <small>m3 ${f(d.m3, 3)} · shuffled ${f(d.shuffled, 3)}</small>` : "…", "dispersion entropy (6 classes), normalised: 1 = random"),
      item("RCMSE CI", okr(ms) ? `${f(ms.ci, 2)} <small>${ms.scales} scales</small>` : "…", "sum of the refined composite multiscale sample entropy over the scales"),
      item("0–1 K", okr(z) ? `${f(z.K, 2)} <small>IAAFT ${f(Dyn.mean(z.sur), 2)}</small>` : "…", "≈ 0 regular, ≈ 1 chaotic or noisy (IAAFT surrogates show what noise with the same spectrum gives)"),
      item("best E · ρ", okr(s) ? `${s.E} · ${f(s.rho[s.E - 1], 2)}` : "…", "embedding dimension with the best simplex forecast of the next beat"),
      item("S-map gain", okr(s) && s.smap ? f(Math.max(...s.smap) - s.smap[0], 3) : "…", "forecast skill gained by local (nonlinear) maps over a global linear one"),
      item("predictability", okr(p) ? `${f(p.rho, 2)} <small>z ${f(p.z, 1)} vs IAAFT</small>` : "…", "simplex skill against IAAFT surrogates; z > 2: nonlinear, learnable structure"),
      item("DMD top mode", dmdTop ? `${f(hz(dmdTop.f), 3)} Hz <small>|λ| ${f(dmdTop.mod, 2)}</small>` : okr(dm) ? "–" : "…", "the least damped oscillatory Koopman mode of the R-R (frequency via the mean R-R)"),
      item("H1 loop", okr(tp) ? `${f(tp.maxPers, 2)} <small>z ${f(tp.z, 1)}</small>` : "…", "longest-living loop of the delay embedding against IAAFT surrogates"),
      ...(S.resp ? [
        item("CCM resp → RR", ccmEnd ? f(ccmEnd[0], 2) : r.noResp ? "–" : "…", "RR xmap resp at the full library: how much respiration is written into the R-R dynamics"),
        item("CCM RR → resp", ccmEnd ? f(ccmEnd[1], 2) : r.noResp ? "–" : "…", "resp xmap RR: the other direction"),
        item("PCMCI links", nLinks != null ? nLinks : r.noResp ? "–" : "…", "cross-variable links at α = 0.01"),
      ] : []),
    ].join("");
  }

  // ---------- small canvas plots ----------
  function canvas2d(cv) {
    const dpr = devicePixelRatio || 1, W = cv.clientWidth || 300, H = cv.clientHeight || 260;
    cv.width = W * dpr; cv.height = H * dpr;
    const ctx = cv.getContext("2d"); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H); ctx.font = FONT;
    return { ctx, W, H };
  }
  function nice(lo, hi, n = 5) {
    const span = hi - lo || 1, e = 10 ** Math.floor(Math.log10(span / n)), m = span / n / e;
    const st = (m < 1.5 ? 1 : m < 3 ? 2 : m < 7 ? 5 : 10) * e, out = [];
    for (let v = Math.ceil(lo / st) * st; v <= hi + 1e-9 * span; v += st) out.push(+v.toPrecision(10));
    return out;
  }
  function message(cv, text) { const { ctx, W, H } = canvas2d(cv); ctx.fillStyle = COL.text; ctx.textAlign = "center"; ctx.fillText(text, W / 2, H / 2); }
  function xy(cv, o) {
    const { ctx, W, H } = canvas2d(cv), L = 50, R = 10, T = 10 + 14 * (o.labels || []).length, B = 32, w = W - L - R, h = H - T - B;
    const tx = (v) => (o.logx ? Math.log10(v) : v), ty = (v) => (o.logy ? Math.log10(v) : v);
    const xs = [], ys = [];
    for (const s of o.series || []) s.x.forEach((x, i) => { const y = s.y[i]; if (x != null && y != null && isFinite(tx(x)) && isFinite(ty(y))) { xs.push(tx(x)); ys.push(ty(y)); } });
    let [x0, x1] = o.xr ? o.xr.map(tx) : [Math.min(...xs), Math.max(...xs)];
    let [y0, y1] = o.yr ? o.yr.map(ty) : [Math.min(...ys), Math.max(...ys)];
    if (!isFinite(x0) || !isFinite(x1)) { x0 = 0; x1 = 1; } if (!isFinite(y0) || !isFinite(y1)) { y0 = 0; y1 = 1; }
    if (x1 === x0) { x0 -= 0.5; x1 += 0.5; } if (y1 === y0) { y0 -= 0.5; y1 += 0.5; }
    if (!o.yr) { const p = 0.06 * (y1 - y0); y0 -= p; y1 += p; }
    const X = (v) => L + (tx(v) - x0) / (x1 - x0) * w, Y = (v) => T + h - (ty(v) - y0) / (y1 - y0) * h;
    ctx.strokeStyle = COL.grid; ctx.fillStyle = COL.text; ctx.lineWidth = 1;
    const tickVals = (a, b, log) => (log ? nice(a, b, 5).filter((v) => Number.isInteger(v)).map((v) => 10 ** v) : nice(a, b));
    ctx.textAlign = "center";
    if (!o.noX) for (const v of tickVals(x0, x1, o.logx)) { const px = X(v); ctx.beginPath(); ctx.moveTo(px, T); ctx.lineTo(px, T + h); ctx.stroke(); ctx.fillText(+v.toPrecision(3), px, T + h + 13); }
    ctx.textAlign = "right";
    if (!o.noY) for (const v of tickVals(y0, y1, o.logy)) { const py = Y(v); ctx.beginPath(); ctx.moveTo(L, py); ctx.lineTo(L + w, py); ctx.stroke(); ctx.fillText(+v.toPrecision(3), L - 5, py + 4); }
    ctx.textAlign = "center"; ctx.fillText(o.xl || "", L + w / 2, H - 3);
    ctx.save(); ctx.translate(11, T + h / 2); ctx.rotate(-Math.PI / 2); ctx.fillText(o.yl || "", 0, 0); ctx.restore();
    ctx.save(); ctx.beginPath(); ctx.rect(L, T, w, h); ctx.clip();
    if (o.under) o.under(ctx, X, Y, { L, T, w, h });
    for (const r of o.hlines || []) {
      ctx.strokeStyle = r.color || "rgba(230,237,243,0.45)"; ctx.setLineDash(r.dash || [4, 4]); ctx.beginPath(); ctx.moveTo(L, Y(r.y)); ctx.lineTo(L + w, Y(r.y)); ctx.stroke(); ctx.setLineDash([]);
      if (r.label) { ctx.fillStyle = COL.text; ctx.textAlign = "right"; ctx.fillText(r.label, L + w - 4, Y(r.y) - 3); }
    }
    for (const s of o.series || []) {
      ctx.strokeStyle = ctx.fillStyle = s.color; ctx.lineWidth = s.width || 1.5; ctx.globalAlpha = s.alpha || 1; ctx.setLineDash(s.dash || []);
      if (s.bars) {
        const bw = Math.max(1, w / s.x.length * 0.8);
        s.x.forEach((x, i) => { if (s.y[i] != null) { const py = Y(s.y[i]), p0 = Y(Math.max(y0, 0)); ctx.fillRect(X(x) - bw / 2, Math.min(py, p0), bw, Math.abs(p0 - py)); } });
      } else if (s.line !== false) {
        ctx.beginPath(); let on = false;
        s.x.forEach((x, i) => { const y = s.y[i]; if (x == null || y == null || !isFinite(tx(x)) || !isFinite(ty(y))) { on = false; return; } if (on) ctx.lineTo(X(x), Y(y)); else { ctx.moveTo(X(x), Y(y)); on = true; } });
        ctx.stroke();
      }
      ctx.setLineDash([]);
      if (s.points) s.x.forEach((x, i) => { const y = s.y[i]; if (x != null && y != null && isFinite(tx(x)) && isFinite(ty(y))) { ctx.beginPath(); ctx.arc(X(x), Y(y), s.points, 0, 2 * Math.PI); ctx.fill(); } });
      ctx.globalAlpha = 1;
    }
    if (o.over) o.over(ctx, X, Y, { L, T, w, h });
    ctx.restore();
    ctx.textAlign = "left";
    (o.labels || []).forEach((lb, k) => { ctx.fillStyle = lb.color || COL.fg; ctx.fillText(lb.text, L + 4, 12 + 14 * k); });
    return { ctx, X, Y };
  }
  const PLOTS = ["p-hvg", "p-ce", "p-ord", "p-mse", "p-01", "p-fc", "p-pred", "p-dmd", "p-tda", "p-mp", "p-ccm", "p-dep", "p-pcmci"];
  function clearPlots() {
    for (const id of PLOTS) message($(id), id === "p-ccm" || id === "p-dep" || id === "p-pcmci" ? (S.resp ? "computing…" : "needs the accelerometer") : "computing…");
    $("p-sindy").textContent = "computing…";
  }

  function plotHVG(r) {
    const ks = [], ps = [], iid = [];
    for (let k = 1; k < r.P.length; k++) { if (r.P[k] > 0) { ks.push(k); ps.push(r.P[k]); } }
    for (let k = 2; k <= Math.max(...ks, 12); k++) iid.push([k, (1 / 3) * (2 / 3) ** (k - 2)]);
    const fit = ks.filter((k) => k >= 4).map((k) => [k, ps[ks.indexOf(4)] ? ps[ks.indexOf(4)] * Math.exp(-r.lambda * (k - 4)) : null]);
    xy($("p-hvg"), {
      logy: true, xl: "degree k", yl: "P(k)",
      series: [{ x: iid.map((q) => q[0]), y: iid.map((q) => q[1]), color: "rgba(230,237,243,0.5)", dash: [4, 4], width: 1 },
               { x: fit.map((q) => q[0]), y: fit.map((q) => q[1]), color: P.orange, width: 1 },
               { x: ks, y: ps, color: COL.ecg, line: false, points: 3 }],
      labels: [{ text: `λ = ${f(r.lambda, 3)} (${verdictHVG(r.lambda)}) · IAAFT ${f(Dyn.mean(r.sur), 3)}`, color: P.orange },
               { text: `dashed: i.i.d. noise (λ = ln 3/2) · KL from it ${f(r.kl, 3)} bit`, color: COL.text }],
    });
  }
  function plotCE() {
    const cv = $("p-ce");
    if (!sel) return;
    const pts = [];
    if (roll) {
      const idx = roll.t.map((_, i) => i).filter((i) => roll.i0[i] >= sel[0] && roll.i1[i] <= sel[1] && roll.H[i] != null);
      idx.forEach((i, k) => pts.push({ H: roll.H[i], C: roll.C[i], w: (k + 1) / idx.length }));
    }
    const o = selRes.ordinal;
    Chaos.renderPlane(cv, pts, o && !o.error ? { H: o.H, C: o.C } : null);
  }
  function plotOrd(r) {
    const sorted = r.counts.map((c, i) => [c, i]).sort((a, b) => b[0] - a[0]);
    const tot = r.counts.reduce((s, v) => s + v, 0);
    xy($("p-ord"), {
      xr: [0, 121], xl: "pattern (sorted by frequency)", yl: "share %",
      series: [{ x: sorted.map((_, i) => i + 1), y: sorted.map((q) => (100 * q[0]) / tot), color: P.green, bars: true }],
      hlines: [{ y: 100 / 120, label: "uniform", color: "rgba(230,237,243,0.4)" }],
      over: (ctx, X, Y, b) => { ctx.fillStyle = P.red; sorted.forEach((q, i) => { if (!q[0]) ctx.fillRect(X(i + 1) - 1, b.T + b.h - 10, 2, 10); }); },
      labels: [{ text: `${r.missing} of 120 never occur · shuffled ${f(r.surMissing, 1)} ± ${f(r.surSd, 1)} (z ${f(r.z, 1)}) · IAAFT ${f(r.iaaftMissing, 1)}`, color: P.red },
               { text: `${r.n} beats: ${r.n - 4} patterns of 5`, color: COL.text }],
    });
  }
  function plotMSE(r) {
    const sc = r.se.map((_, i) => i + 1);
    xy($("p-mse"), {
      xl: "scale (beats averaged)", yl: "sample entropy",
      series: [{ x: sc, y: r.shuffled, color: P.grey, dash: [4, 4], points: 2 }, { x: sc, y: r.iaaft, color: P.blue, dash: [2, 3], points: 2 },
               { x: sc, y: r.se, color: P.violet, width: 2, points: 3 }],
      labels: [{ text: `data · CI ${f(r.ci, 2)}`, color: P.violet }, { text: "shuffled (white noise)", color: P.grey }, { text: "IAAFT (linear correlations only)", color: P.blue }],
    });
  }
  function plot01(r) {
    const e = r.example;
    xy($("p-01"), {
      xl: "p", yl: "q",
      series: [{ x: e.p, y: e.q, color: P.red, width: 1 }],
      labels: [{ text: `K = ${f(r.K, 2)} (median of ${r.Ks.length} c) · IAAFT ${r.sur.map((v) => f(v, 2)).join(" ")}`, color: P.red },
               { text: `walk for c = ${f(e.c, 2)}: bounded = regular, spreading = chaotic / noisy`, color: COL.text }],
    });
  }
  function plotFC(r) {
    const cv = $("p-fc"), Es = r.rho.map((_, i) => i + 1);
    // two panels side by side: E (left), theta (right) mapped onto one x axis 1..8 | 10..18
    const th = r.thetas, tx = th.map((_, i) => 10 + i * 8 / (th.length - 1));
    xy(cv, {
      xr: [0.5, 18.5], yr: [Math.min(0, ...r.rho.filter((v) => v != null), ...(r.smap || []).filter((v) => v != null)) - 0.05, 1], xl: "E (simplex)  |  θ (S-map)", yl: "forecast skill ρ",
      series: [{ x: Es, y: r.rho, color: COL.ecg, points: 3 }, { x: tx, y: r.smap || [], color: P.orange, points: 3 }],
      over: (ctx, X, Y, b) => {
        ctx.fillStyle = COL.text; ctx.textAlign = "center";
        th.forEach((t, i) => ctx.fillText(String(t), X(tx[i]), b.T + b.h - 4));
        ctx.strokeStyle = COL.grid; ctx.beginPath(); ctx.moveTo(X(9.2), b.T); ctx.lineTo(X(9.2), b.T + b.h); ctx.stroke();
      },
      labels: [{ text: `simplex: best E = ${r.E} (ρ ${f(r.rho[r.E - 1], 2)})`, color: COL.ecg },
               { text: `S-map (E = ${r.Esm}): ρ(θ=0) ${f(r.smap && r.smap[0], 2)} → max ${f(r.smap && Math.max(...r.smap), 2)}`, color: P.orange }],
    });
  }
  function plotPred(r) {
    const ys = r.sur.map(() => 0);
    xy($("p-pred"), {
      xl: "forecast skill ρ (next beat)", yl: "", yr: [-1, 1], noY: true,
      xr: [Math.min(r.rho, ...r.sur) - 0.02, Math.max(r.rho, ...r.sur) + 0.02],
      series: [{ x: r.sur, y: ys.map((_, i) => -0.6 + 1.2 * i / Math.max(1, ys.length - 1)), color: P.grey, line: false, points: 3 },
               { x: [r.rho, r.rho], y: [-1, 1], color: P.red, width: 2 }],
      labels: [{ text: `data ρ = ${f(r.rho, 3)} · ${r.rank} of ${r.sur.length} surrogates ≥ it · z = ${f(r.z, 1)}`, color: P.red },
               { text: "grey: IAAFT surrogates (same spectrum and values)", color: COL.text }],
    });
  }
  function plotDMD(r) {
    const cv = $("p-dmd");
    if (!r.rr) { message(cv, "too few beats"); return; }
    const hz = (fc) => fc / (selRes.meanRR / 1000);
    const pts = (d) => d ? d.eig : [];
    xy(cv, {
      xr: [-1.15, 1.15], yr: [-1.15, 1.15], xl: "Re λ", yl: "Im λ",
      under: (ctx, X, Y) => { ctx.strokeStyle = "rgba(230,237,243,0.35)"; ctx.beginPath(); ctx.ellipse(X(0), Y(0), X(1) - X(0), Y(0) - Y(1), 0, 0, 2 * Math.PI); ctx.stroke(); },
      series: [{ x: pts(r.rrResp).map((e) => e.re), y: pts(r.rrResp).map((e) => e.im), color: P.blue, line: false, points: 3 },
               { x: pts(r.rr).map((e) => e.re), y: pts(r.rr).map((e) => e.im), color: P.orange, line: false, points: 4 }],
      over: (ctx, X, Y) => {
        ctx.fillStyle = P.orange; ctx.textAlign = "left";
        for (const e of pts(r.rr)) if (e.im > 1e-6 && e.mod > 0.6) ctx.fillText(`${hz(e.f).toFixed(2)} Hz`, X(e.re) + 5, Y(e.im) - 4);
      },
      labels: [{ text: `R-R (${r.rr.delays} delays, rank ${r.rr.rank}, keeps ${f(100 * r.rr.kept, 0)} % of the variance)`, color: P.orange },
               ...(r.rrResp ? [{ text: "R-R + respiration", color: P.blue }] : [])],
    });
  }
  function plotTDA(r) {
    const smax = Math.max(...r.sur), cv = $("p-tda"), mx = Math.max(1e-3, ...r.h1.map((q) => q[1]), ...r.h1.map((q) => q[0] + smax)) * 1.15;
    xy(cv, {
      xr: [0, mx], yr: [0, mx], xl: "birth", yl: "death",
      under: (ctx, X, Y) => {
        ctx.fillStyle = "rgba(107,116,128,0.25)";
        ctx.beginPath(); ctx.moveTo(X(0), Y(0)); ctx.lineTo(X(mx), Y(mx)); ctx.lineTo(X(mx - smax), Y(mx)); ctx.lineTo(X(0), Y(smax)); ctx.closePath(); ctx.fill();
        ctx.strokeStyle = "rgba(230,237,243,0.4)"; ctx.beginPath(); ctx.moveTo(X(0), Y(0)); ctx.lineTo(X(mx), Y(mx)); ctx.stroke();
      },
      series: [{ x: r.h0.map(() => 0), y: r.h0.map((q) => q[1]), color: P.grey, line: false, points: 2 },
               { x: r.h1.map((q) => q[0]), y: r.h1.map((q) => q[1]), color: P.red, line: false, points: 3.5 }],
      labels: [{ text: `H1 (loops): ${r.h1.length} · longest ${f(r.maxPers, 2)} · IAAFT max ${f(smax, 2)} · z ${f(r.z, 1)}`, color: P.red },
               { text: `H0 (components, grey) · ${r.landmarks.length} landmarks · E = ${r.E}, τ = ${r.tau}`, color: COL.text }],
    });
  }
  function plotMP() {
    const cv = $("p-mp");
    if (!sel) return;
    if (!mp) { message(cv, roll ? "matrix profile: computing…" : "waits for the sliding windows…"); return; }
    const [a, b] = sel, m = mp.m;
    let motif = -1, discord = -1;
    for (let i = a; i + m <= b && i < mp.mp.length; i++) {
      const v = mp.mp[i]; if (v == null) continue;
      if (motif < 0 || v < mp.mp[motif]) motif = i;
      if (discord < 0 || v > mp.mp[discord]) discord = i;
    }
    const pair = motif >= 0 ? mp.idx[motif] : -1;
    const xs = [], ys = [], mpv = [];
    for (let i = a; i < b; i++) { xs.push(S.t[i]); ys.push(S.bad[i] ? null : S.rr[i]); mpv.push(i < mp.mp.length ? mp.mp[i] : null); }
    const rrv = ys.filter((v) => v != null), lo = Math.min(...rrv), hi = Math.max(...rrv);
    const scaled = mpv.map((v) => (v == null ? null : lo - (hi - lo) * 0.15 - (hi - lo) * 0.6 * (1 - Math.min(1, v))));
    const seg = (i0, col) => {
      if (i0 < 0) return null;
      const x = [], y = []; for (let i = i0; i < i0 + m && i < S.t.length; i++) { x.push(S.t[i]); y.push(S.rr[i]); }
      return { x, y, color: col, width: 2.2 };
    };
    const ser = [{ x: xs, y: ys, color: COL.ecg, width: 1 }, { x: xs, y: scaled, color: P.yellow, width: 1, alpha: 0.8 }];
    const inside = (i) => i >= a && i + m <= b;
    for (const s of [seg(motif, P.blue), inside(pair) ? seg(pair, P.blue) : null, seg(discord, P.red)]) if (s) ser.push(s);
    xy(cv, {
      noX: true, xr: [xs[0], xs[xs.length - 1]], xl: "time", yl: "R-R ms  ·  profile (yellow, low = similar)", series: ser,
      over: (ctx, X, Y, bx) => { ctx.fillStyle = COL.text; ctx.textAlign = "left"; ctx.fillText(clock(xs[0]), bx.L + 2, bx.T + bx.h - 4); ctx.textAlign = "right"; ctx.fillText(clock(xs[xs.length - 1]), bx.L + bx.w - 2, bx.T + bx.h - 4); },
      labels: [{ text: `motif (blue): ${motif >= 0 ? clock(S.t[motif]) : "–"} ≈ ${pair >= 0 ? clock(S.t[pair]) : "–"}${pair >= 0 && (pair < a || pair >= b) ? " (outside the period)" : ""}`, color: P.blue },
               { text: `discord (red): ${discord >= 0 ? clock(S.t[discord]) + " · distance " + f(mp.mp[discord], 2) : "–"} · ${m}-beat stretches`, color: P.red }],
    });
  }
  function plotCCM(r) {
    const cols = [P.blue, P.grey, P.violet, "#8b96a5"];
    xy($("p-ccm"), {
      xl: "library size L (beats)", yl: "cross-map skill ρ", logx: true,
      series: r.pairs.map((p, k) => ({ x: p.curve.map((c) => c.L), y: p.curve.map((c) => c.rho), color: cols[k], points: 3, dash: k % 2 ? [4, 3] : [] })),
      hlines: [{ y: 0 }],
      labels: r.pairs.map((p, k) => ({ text: `${p.name}: ${f(p.curve[p.curve.length - 1].rho, 2)}`, color: cols[k] })),
    });
  }
  function plotDep(r) {
    const ser = [], lab = [], over = [];
    const add = (d, col, name) => {
      if (!d) return;
      const lags = d.map((q) => q.lag);
      ser.push({ x: lags, y: d.map((q) => q.dcor.v), color: col, points: 2.5 }, { x: lags, y: d.map((q) => q.hsic.v), color: col, dash: [4, 3], width: 1 });
      const z = d.find((q) => q.lag === 0);
      over.push([z.dcor.thr, z.hsic.thr, col]);
      lab.push({ text: `RR – ${name}: dCor ${f(z.dcor.v, 2)} (95 % ${f(z.dcor.thr, 2)}) · HSIC ${f(z.hsic.v, 3)} (${f(z.hsic.thr, 3)})`, color: col });
    };
    add(r.resp, P.blue, "resp"); add(r.move, P.violet, "move");
    xy($("p-dep"), {
      xl: "lag (beats; + = the other variable leads)", yl: "dependence", yr: [0, 1],
      series: ser, labels: lab,
      over: (ctx, X, Y) => { for (const [a, b, c] of over) { ctx.fillStyle = c; ctx.beginPath(); ctx.arc(X(0), Y(a), 4, 0, 7); ctx.fill(); ctx.strokeStyle = c; ctx.beginPath(); ctx.arc(X(0), Y(b), 4, 0, 7); ctx.stroke(); } },
    });
  }
  function plotPCMCI(r) {
    const cv = $("p-pcmci"), { ctx, W, H } = canvas2d(cv), N = r.names.length;
    const pos = N === 2 ? [[W * 0.28, H * 0.45], [W * 0.72, H * 0.45]] : [[W * 0.5, H * 0.24], [W * 0.27, H * 0.7], [W * 0.73, H * 0.7]];
    const sig = r.links.filter((l) => l.sig);
    const groups = {};
    for (const l of sig) (groups[`${l.from}>${l.to}`] = groups[`${l.from}>${l.to}`] || []).push(l);
    ctx.lineCap = "round";
    for (const [k, ls] of Object.entries(groups)) {
      const [i, j] = k.split(">").map(Number);
      if (i === j) continue;
      const vmax = ls.reduce((m, l) => (Math.abs(l.v) > Math.abs(m.v) ? l : m));
      const [x0, y0] = pos[i], [x1, y1] = pos[j], dx = x1 - x0, dy = y1 - y0, L = Math.hypot(dx, dy), nx = -dy / L, ny = dx / L;
      const off = 14, sx = x0 + dx * 0.16 + nx * off, sy = y0 + dy * 0.16 + ny * off, ex = x1 - dx * 0.16 + nx * off, ey = y1 - dy * 0.16 + ny * off;
      ctx.strokeStyle = ctx.fillStyle = vmax.v > 0 ? P.red : P.blue; ctx.lineWidth = 1 + 6 * Math.min(1, Math.abs(vmax.v) * 2);
      ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(ex, ey); ctx.stroke();
      const ang = Math.atan2(ey - sy, ex - sx);
      ctx.beginPath(); ctx.moveTo(ex, ey); ctx.lineTo(ex - 12 * Math.cos(ang - 0.4), ey - 12 * Math.sin(ang - 0.4)); ctx.lineTo(ex - 12 * Math.cos(ang + 0.4), ey - 12 * Math.sin(ang + 0.4)); ctx.fill();
      ctx.fillStyle = COL.fg; ctx.font = FONT; ctx.textAlign = "center";
      ctx.fillText(ls.map((l) => `τ${l.tau} ${l.v > 0 ? "+" : ""}${l.v.toFixed(2)}`).join(", "), (sx + ex) / 2 + nx * 14, (sy + ey) / 2 + ny * 14);
    }
    r.names.forEach((nm, i) => {
      const [x, y] = pos[i];
      ctx.fillStyle = "#1b2130"; ctx.strokeStyle = COL.fg; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(x, y, 26, 0, 7); ctx.fill(); ctx.stroke();
      ctx.fillStyle = COL.fg; ctx.font = "bold 13px sans-serif"; ctx.textAlign = "center"; ctx.fillText(nm, x, y + 4);
      const self = (groups[`${i}>${i}`] || []).map((l) => `τ${l.tau} ${l.v > 0 ? "+" : ""}${l.v.toFixed(2)}`).join(" ");
      ctx.font = FONT; ctx.fillStyle = COL.text; if (self) ctx.fillText(`self: ${self}`, x, y < H * 0.4 ? y - 34 : y + 42);
    });
    ctx.textAlign = "left"; ctx.fillStyle = COL.text;
    ctx.fillText(`α = ${r.alpha}, lags 1–${r.tauMax} beats · ${sig.filter((l) => l.from !== l.to).length} cross links`, 8, H - 8);
  }
  function showSindy(r) {
    const eq = (s) => {
      if (!s) return "";
      const t = s.terms.map((q, k) => `${k && q.c >= 0 ? "+ " : q.c < 0 ? "− " : ""}${Math.abs(q.c).toFixed(3)}${q.name === "1" ? "" : " " + q.name}`).join(" ");
      return `<b style="color:var(--text)">RR(n+1) = ${t}</b><br>${s.vars} (z-scored) · ${s.terms.length} of ${s.nLib} library terms<br>` +
        `R² train ${s.r2Train.toFixed(3)} · <b>test ${s.r2Test.toFixed(3)}</b> · linear model, same inputs: test ${s.r2TestLinear.toFixed(3)}`;
    };
    $("p-sindy").innerHTML = (r.withResp ? `<p>With respiration:<br>${eq(r.withResp)}</p>` : "") + `<p>R-R only:<br>${eq(r.rrOnly)}</p>` +
      `<p>Polynomial terms surviving the threshold beyond the linear ones = a nonlinear map; test R² well above the linear one = it is real.</p>`;
  }

  // ---------- wiring ----------
  const err = (e) => { $("d-info").textContent = "error: " + e.message; console.error(e); };
  $("d-run").addEventListener("click", () => load().catch(err));
  $("d-ses").addEventListener("change", () => { history.replaceState(null, "", `#s=${$("d-ses").value}`); load().catch(err); });
  for (const id of ["d-series", "d-w", "d-s", "d-e", "d-m", "d-bad"]) $(id).addEventListener("change", () => { if (ses) analyse(sel ? [S.t[sel[0]], S.t[sel[1] - 1]] : null); });
  let rt = 0;
  function replot() {
    const map = { hvg: plotHVG, ordinal: plotOrd, rcmse: plotMSE, zeroOne: plot01, simplex: plotFC, predict: plotPred, dmd: plotDMD, topology: plotTDA,
                  ccm: plotCCM, dependence: plotDep, pcmci: plotPCMCI };
    for (const [k, fn] of Object.entries(map)) if (selRes[k] && !selRes[k].error) fn(selRes[k]);
    plotCE(); plotMP();
  }
  addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(() => { if (S) { drawLanes(); updateLanes(); if (sel) replot(); } }, 300); });
  sessions().then(() => { if (new URLSearchParams(location.hash.slice(1)).get("s")) load().catch(err); });
})();
