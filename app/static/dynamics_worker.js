/* The /dynamics page's analyses, off the page's thread (dynamics.js).
 *   { id, kind: "rolling", t, rr, bad, gap, lost, resp, move, o } -> { id, part: true, res, frac } ... { id, res }
 *   { id, kind: "mp", rr, valid, m }                              -> { id, frac } ... { id, res }
 *   { id, kind: "sel", rr, resp, move, o }                        -> { id, name, res } per method ... { id, done: true }
 */
importScripts("/static/hrv.js", "/static/chaos.js", "/static/dynamics.js");

function rolling(m) {
  const { t, rr, resp, move, o } = m, n = rr.length;
  const okW = HRV.budget({ bad: m.bad, gap: m.gap, lost: m.lost }, n, o.maxBad);
  const out = { t: [], i0: [], i1: [], lambda: [], H: [], C: [], dC: [], forbZ: [], forb: [], dispEn: [], ci: [], K: [],
                rho: [], nl: [], ccmRtoR: [], ccmRRtoResp: [], dcorResp: [], dcorMove: [] };
  const W = o.W, S = o.S, E = o.E;
  const push = (k, v) => out[k].push(v == null || v !== v ? null : v);
  let last = Date.now();
  const has = (a, i0, i1) => { if (!a) return false; for (let i = i0; i < i1; i++) if (a[i] == null || a[i] !== a[i]) return false; return true; };
  for (let i0 = 0; i0 + W <= n; i0 += S) {
    const i1 = i0 + W;
    out.t.push(t[i0 + (W >> 1)]); out.i0.push(i0); out.i1.push(i1);
    if (!okW(i0, i1)) { for (const k of Object.keys(out)) if (!["t", "i0", "i1"].includes(k)) out[k].push(null); continue; }
    const x = rr.subarray(i0, i1);
    push("lambda", Dyn.hvg(x).lambda);
    const od = Dyn.ordinal(x, { nSur: 8, seed: i0 + 1 });
    push("H", od.H); push("C", od.C); push("dC", Chaos.aboveNoise(od.H, od.C)); push("forbZ", od.z); push("forb", od.missing);
    push("dispEn", Dyn.dispEn(x));
    push("ci", Dyn.rcmse(x, { scales: 5 }).ci);
    push("K", Dyn.zeroOne(x, { nc: 40, seed: i0 + 3 }).K);
    push("rho", Dyn.simplex(x, E));
    const sm = Dyn.smap(x, E, [0, 2]);
    push("nl", sm ? sm[1] - sm[0] : null);
    if (has(resp, i0, i1)) {
      const r = Array.from(resp.subarray(i0, i1));
      const a = Dyn.ccm(r, x, E, [W - E + 1], 1, 1), b = Dyn.ccm(x, r, E, [W - E + 1], 1, 1);
      push("ccmRtoR", a.length ? a[a.length - 1].rho : null);       // RR xmap resp: resp drives RR
      push("ccmRRtoResp", b.length ? b[b.length - 1].rho : null);   // resp xmap RR: RR drives resp
      push("dcorResp", Dyn.dcorPair(Dyn.zscore(x), Dyn.zscore(r), 0).v);
    } else { push("ccmRtoR", null); push("ccmRRtoResp", null); push("dcorResp", null); }
    push("dcorMove", has(move, i0, i1) ? Dyn.dcorPair(Dyn.zscore(x), Dyn.zscore(Array.from(move.subarray(i0, i1))), 0).v : null);
    if (Date.now() - last > 600) { last = Date.now(); postMessage({ id: m.id, part: true, res: out, frac: i1 / n }); }
  }
  return out;
}

function selection(m) {
  const { rr, resp, move, o } = m, E = o.E, x = rr;
  const send = (name, f) => {
    let res = null;
    try { res = f(); } catch (e) { res = { error: String(e && e.message || e) }; }
    postMessage({ id: m.id, name, res });
  };
  const r = Dyn.rng(17);
  send("hvg", () => {
    const h = Dyn.hvg(x), sur = [];
    for (let k = 0; k < 19; k++) sur.push(Dyn.hvg(Dyn.iaaft(x, r, 15)).lambda);
    return { ...h, sur };
  });
  send("ordinal", () => {
    const od = Dyn.ordinal(x, { nSur: 30 });
    const ia = []; for (let k = 0; k < 10; k++) { const c = Dyn.patternCounts(Dyn.iaaft(x, r, 15), 5); ia.push(c.filter((v) => !v).length); }
    return { ...od, dC: Chaos.aboveNoise(od.H, od.C), iaaftMissing: Dyn.mean(ia) };
  });
  send("dispEn", () => {
    const sh = [], ia = [];
    for (let k = 0; k < 10; k++) { sh.push(Dyn.dispEn(Dyn.shuffle(x, r), 3)); ia.push(Dyn.dispEn(Dyn.iaaft(x, r, 15), 3)); }
    return { m2: Dyn.dispEn(x, 2), m3: Dyn.dispEn(x, 3), shuffled: Dyn.mean(sh), iaaft: Dyn.mean(ia) };
  });
  send("rcmse", () => {
    const scales = Math.max(3, Math.min(20, Math.floor(x.length / 60)));
    const main = Dyn.rcmse(x, { scales }), sh = Dyn.rcmse(Dyn.shuffle(x, r), { scales }), ia = Dyn.rcmse(Dyn.iaaft(x, r, 15), { scales });
    return { se: main.se, ci: main.ci, shuffled: sh.se, iaaft: ia.se, scales };
  });
  send("zeroOne", () => {
    const z = Dyn.zeroOne(x), sur = [];
    for (let k = 0; k < 5; k++) sur.push(Dyn.zeroOne(Dyn.iaaft(x, r, 15), { nc: 40 }).K);
    return { K: z.K, Ks: z.Ks, example: z.example, sur };
  });
  send("simplex", () => {
    const be = Dyn.bestE(x, 8), thetas = [0, 0.25, 0.5, 1, 2, 4, 8];
    const sm = Dyn.smap(x, Math.max(2, be.E), thetas);
    return { ...be, thetas, smap: sm, Esm: Math.max(2, be.E) };
  });
  send("predict", () => Dyn.predictability(x, Math.max(2, E), 19, 5));
  send("dmd", () => {
    const one = Dyn.dmd([x], o.dmdDelays, o.dmdRank);
    const two = resp ? Dyn.dmd([x, resp], o.dmdDelays, o.dmdRank) : null;
    return { rr: one, rrResp: two };
  });
  send("topology", () => Dyn.topology(x, 3, 80, 9, 21));
  if (resp) {
    send("ccm", () => {
      const n = x.length, Ls = [];
      for (let L = 20; L < n - E; L = Math.round(L * 1.5)) Ls.push(L);
      Ls.push(n - E + 1);
      const out = { Ls, pairs: [] };
      const pair = (a, b, name) => out.pairs.push({ name, curve: Dyn.ccm(a, b, E, Ls, 5, 3) });
      pair(resp, x, "RR xmap resp (resp → RR)");
      pair(x, resp, "resp xmap RR (RR → resp)");
      if (move) { pair(move, x, "RR xmap move (move → RR)"); pair(x, move, "move xmap RR (RR → move)"); }
      return out;
    });
    send("dependence", () => {
      const lim = (a) => (a.length > 700 ? a.slice(a.length / 2 - 350, a.length / 2 + 350) : a);
      return { resp: Dyn.lagDependence(lim(Array.from(x)), lim(Array.from(resp)), 8, 99, 1),
               move: move ? Dyn.lagDependence(lim(Array.from(x)), lim(Array.from(move)), 8, 99, 2) : null };
    });
    send("pcmci", () => ({ names: move ? ["RR", "resp", "move"] : ["RR", "resp"],
                           ...Dyn.pcmci(move ? [x, resp, move] : [x, resp], { tauMax: 6, alpha: 0.01 }) }));
  }
  send("sindy", () => ({ withResp: resp ? Dyn.sindy(x, resp, { threshold: 0.05 }) : null, rrOnly: Dyn.sindy(x, null, { threshold: 0.05 }) }));
  postMessage({ id: m.id, done: true });
}

onmessage = (e) => {
  const m = e.data;
  try {
    if (m.kind === "rolling") postMessage({ id: m.id, res: rolling(m) });
    else if (m.kind === "mp") postMessage({ id: m.id, res: Dyn.matrixProfile(m.rr, m.m, m.valid, (f) => postMessage({ id: m.id, frac: f })) });
    else if (m.kind === "sel") selection(m);
  } catch (err) {
    postMessage({ id: m.id, error: String(err && err.stack || err) });
  }
};
