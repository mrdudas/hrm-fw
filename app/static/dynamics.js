/* Nonlinear dynamics of the R-R series (the /dynamics page): methods beyond the
 * classic HRV / DFA / MFDFA set, all on beat-indexed series.
 *
 * One variable (the R-R series x):
 *   hvg        horizontal visibility graph (Luque et al. 2009). For i.i.d. noise the
 *              degree distribution is P(k) = (1/3)(2/3)^(k-2): exponential with
 *              lambda = ln(3/2). lambda < ln 3/2: chaotic; > ln 3/2: correlated
 *              stochastic (Lacasa & Toral 2010).
 *   ordinal    permutation entropy H and statistical complexity C (Bandt & Pompe,
 *              Rosso 2007: the complexity-entropy plane), and forbidden ordinal
 *              patterns (Amigó): patterns that never occur, against shuffled
 *              surrogates of the same length.
 *   dispEn     dispersion entropy (Rostaghi & Azami 2016).
 *   rcmse      refined composite multiscale sample entropy (Wu et al. 2014).
 *   zeroOne    0-1 test for chaos (Gottwald & Melbourne 2009, correlation method):
 *              K ~ 0 regular, ~ 1 chaotic -- but noise also gives ~ 1.
 *   matrixProfile  z-normalised nearest-neighbour distance of every subsequence
 *              (STOMP, Yeh / Zhu et al. 2016): motifs (low) and discords (high).
 *   simplex / smap  Sugihara-May simplex forecasting and the S-map nonlinearity
 *              test; predictability against IAAFT surrogates.
 *   dmd        Hankel (delay) DMD: a linear Koopman approximation, eigenvalues as
 *              frequencies (Hz via the mean R-R) and growth / decay.
 *   persistence  Vietoris-Rips persistent homology (H0, H1) of the delay embedding.
 * Several variables (per beat: R-R, respiration and movement from the chest
 * accelerometer):
 *   ccm        convergent cross mapping (Sugihara et al. 2012).
 *   dcor / hsic  distance correlation (Székely) and Hilbert-Schmidt independence
 *              (Gretton) with permutation thresholds, over lags.
 *   pcmci      PCMCI with partial correlation (Runge et al. 2019): lagged causal graph.
 *   sindy      sparse identification of the one-step map (Brunton et al. 2016, STLSQ).
 *
 * Plain script: window.Dyn in the browser / worker, module.exports in node.
 */
(function (root) {
  "use strict";

  // ---------- helpers ----------
  function rng(seed) { let s = seed >>> 0 || 1; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
  function gauss(r) { return Math.sqrt(-2 * Math.log(r() + 1e-300)) * Math.cos(2 * Math.PI * r()); }
  function mean(x) { let s = 0; for (let i = 0; i < x.length; i++) s += x[i]; return s / x.length; }
  function sd(x) { const m = mean(x); let s = 0; for (let i = 0; i < x.length; i++) s += (x[i] - m) ** 2; return Math.sqrt(s / Math.max(1, x.length - 1)); }
  function zscore(x) { const m = mean(x), s = sd(x) || 1; return Float64Array.from(x, (v) => (v - m) / s); }
  function corr(a, b) {
    const n = Math.min(a.length, b.length);
    let ma = 0, mb = 0; for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
    ma /= n; mb /= n;
    let sab = 0, saa = 0, sbb = 0;
    for (let i = 0; i < n; i++) { const p = a[i] - ma, q = b[i] - mb; sab += p * q; saa += p * p; sbb += q * q; }
    return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : 0;
  }
  function shuffle(x, r) {
    const y = Float64Array.from(x);
    for (let i = y.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); const t = y[i]; y[i] = y[j]; y[j] = t; }
    return y;
  }
  function median(a) { const s = Array.from(a).sort((p, q) => p - q); const n = s.length; return n ? (n % 2 ? s[n >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2) : NaN; }
  function quantile(a, q) { const s = Array.from(a).sort((p, r) => p - r); return s.length ? s[Math.min(s.length - 1, Math.max(0, Math.round(q * (s.length - 1))))] : NaN; }

  // ---------- FFT (radix 2, Bluestein for any length) ----------
  function fft2(re, im, inv) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const a = (inv ? 2 : -2) * Math.PI / len, wr = Math.cos(a), wi = Math.sin(a);
      for (let i = 0; i < n; i += len) {
        let cr = 1, ci = 0;
        for (let k = 0; k < len / 2; k++) {
          const ur = re[i + k], ui = im[i + k];
          const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci, vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
          re[i + k] = ur + vr; im[i + k] = ui + vi; re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
          const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
        }
      }
    }
  }
  const bluesteinCache = new Map();
  function dft(reIn, imIn, inv) {           // any length, unnormalised
    const n = reIn.length;
    if ((n & (n - 1)) === 0) { const re = Float64Array.from(reIn), im = Float64Array.from(imIn); fft2(re, im, inv); return [re, im]; }
    let m = 1; while (m < 2 * n - 1) m <<= 1;
    const key = n + (inv ? "i" : "f");
    let ch = bluesteinCache.get(key);
    if (!ch) {
      const wr = new Float64Array(n), wi = new Float64Array(n);
      for (let k = 0; k < n; k++) { const a = (inv ? 1 : -1) * Math.PI * ((k * k) % (2 * n)) / n; wr[k] = Math.cos(a); wi[k] = Math.sin(a); }
      const br = new Float64Array(m), bi = new Float64Array(m);
      br[0] = wr[0]; bi[0] = -wi[0];
      for (let k = 1; k < n; k++) { br[k] = br[m - k] = wr[k]; bi[k] = bi[m - k] = -wi[k]; }
      fft2(br, bi, false);
      ch = { wr, wi, br, bi };
      if (bluesteinCache.size > 8) bluesteinCache.clear();
      bluesteinCache.set(key, ch);
    }
    const ar = new Float64Array(m), ai = new Float64Array(m);
    for (let k = 0; k < n; k++) { ar[k] = reIn[k] * ch.wr[k] - imIn[k] * ch.wi[k]; ai[k] = reIn[k] * ch.wi[k] + imIn[k] * ch.wr[k]; }
    fft2(ar, ai, false);
    for (let k = 0; k < m; k++) { const r = ar[k] * ch.br[k] - ai[k] * ch.bi[k]; ai[k] = ar[k] * ch.bi[k] + ai[k] * ch.br[k]; ar[k] = r; }
    fft2(ar, ai, true);
    const re = new Float64Array(n), im = new Float64Array(n);
    for (let k = 0; k < n; k++) { const r = ar[k] / m, i = ai[k] / m; re[k] = r * ch.wr[k] - i * ch.wi[k]; im[k] = r * ch.wi[k] + i * ch.wr[k]; }
    return [re, im];
  }

  // IAAFT surrogate (Schreiber & Schmitz 1996): same values and (nearly) the same
  // power spectrum, nonlinear structure destroyed
  function iaaft(x, r, iters = 30) {
    const n = x.length, sorted = Float64Array.from(x).sort();
    const [fr, fi] = dft(x, new Float64Array(n), false);
    const amp = Float64Array.from(fr, (v, k) => Math.hypot(v, fi[k]));
    let y = shuffle(x, r);
    const rankAssign = (z) => {
      const idx = Array.from(z.keys()).sort((a, b) => z[a] - z[b]);
      const out = new Float64Array(n);
      idx.forEach((k, rank) => { out[k] = sorted[rank]; });
      return out;
    };
    for (let it = 0; it < iters; it++) {
      const [yr, yi] = dft(y, new Float64Array(n), false);
      for (let k = 0; k < n; k++) { const a = Math.hypot(yr[k], yi[k]) || 1; yr[k] *= amp[k] / a; yi[k] *= amp[k] / a; }
      const [zr] = dft(yr, yi, true);
      for (let k = 0; k < n; k++) zr[k] /= n;
      const next = rankAssign(zr);
      let same = true; for (let k = 0; k < n; k++) if (next[k] !== y[k]) { same = false; break; }
      y = next;
      if (same) break;
    }
    return y;
  }

  // ---------- horizontal visibility graph ----------
  const LN15 = Math.log(1.5);
  function hvgDegrees(x) {
    const n = x.length, deg = new Int32Array(n), st = [];
    for (let j = 0; j < n; j++) {
      while (st.length && x[st[st.length - 1]] < x[j]) { deg[st.pop()]++; deg[j]++; }
      if (st.length) { const k = st[st.length - 1]; deg[k]++; deg[j]++; if (x[k] === x[j]) st.pop(); }
      st.push(j);
    }
    return deg;
  }
  // lambda of the exponential tail P(k) ~ exp(-lambda k), k >= k0 (discrete-exponential MLE)
  function hvg(x, k0 = 4) {
    const deg = hvgDegrees(x), n = deg.length;
    let s = 0, m = 0, kmax = 0;
    for (const k of deg) { if (k > kmax) kmax = k; if (k >= k0) { s += k - k0; m++; } }
    const mu = m ? s / m : NaN, lambda = mu > 0 ? Math.log((1 + mu) / mu) : NaN;
    const P = new Float64Array(kmax + 1);
    for (const k of deg) P[k] += 1 / n;
    // distance from the i.i.d. distribution (Kullback-Leibler, bits)
    let kl = 0;
    for (let k = 2; k <= kmax; k++) if (P[k] > 0) kl += P[k] * Math.log2(P[k] / ((1 / 3) * (2 / 3) ** (k - 2)));
    return { lambda, P: Array.from(P), kmax, kl, n };
  }

  // ---------- ordinal patterns ----------
  const FACT = [1, 1, 2, 6, 24, 120, 720, 5040];
  function patternIndex(x, i, D) {
    let idx = 0;
    for (let a = 0; a < D; a++) {
      let smaller = 0;
      for (let b = a + 1; b < D; b++) if (x[i + b] < x[i + a]) smaller++;
      idx += smaller * FACT[D - 1 - a];
    }
    return idx;
  }
  function patternCounts(x, D) {
    const c = new Float64Array(FACT[D]);
    for (let i = 0; i + D <= x.length; i++) c[patternIndex(x, i, D)]++;
    return c;
  }
  function hcOf(cnt) {
    const n = cnt.length, tot = cnt.reduce((s, v) => s + v, 0), lnN = Math.log(n);
    const P = Array.from(cnt, (v) => v / tot);
    const S = (p) => { let s = 0; for (const v of p) if (v > 0) s -= v * Math.log(v); return s; };
    const H = S(P) / lnN, M = P.map((v) => (v + 1 / n) / 2);
    const js = S(M) - S(P) / 2 - lnN / 2;
    const q0 = -2 / (((n + 1) / n) * Math.log(n + 1) - 2 * Math.log(2 * n) + lnN);
    return { H, C: q0 * js * H };
  }
  // permutation entropy + complexity (D = 4), forbidden patterns (D = 5) against nSur shuffles
  function ordinal(x, o = {}) {
    const D = o.D || 4, Df = o.Df || 5, r = rng(o.seed || 7), nSur = o.nSur ?? 10;
    const pc = patternCounts(x, D), hc = hcOf(pc);
    const fc = patternCounts(x, Df);
    let missing = 0; for (const v of fc) if (!v) missing++;
    const sur = [];
    for (let k = 0; k < nSur; k++) { const c = patternCounts(shuffle(x, r), Df); let m = 0; for (const v of c) if (!v) m++; sur.push(m); }
    const ms = sur.length ? mean(sur) : NaN, ss = sur.length > 1 ? sd(sur) : NaN;
    return { H: hc.H, C: hc.C, D, Df, counts: Array.from(fc), missing, surMissing: ms, surSd: ss,
             z: ss > 0 ? (missing - ms) / ss : NaN, n: x.length };
  }

  // ---------- dispersion entropy ----------
  function erfc(z) {             // Numerical Recipes erfcc
    const t = 1 / (1 + 0.5 * Math.abs(z));
    const r = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 +
      t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
    return z >= 0 ? r : 2 - r;
  }
  const ncdf = (z) => 0.5 * erfc(-z / Math.SQRT2);
  function dispEn(x, m = 2, c = 6) {
    const z = zscore(x), n = z.length, cls = new Int32Array(n);
    for (let i = 0; i < n; i++) cls[i] = Math.min(c, Math.max(1, Math.round(c * ncdf(z[i]) + 0.5))) - 1;
    const N = c ** m, cnt = new Float64Array(N);
    let tot = 0;
    for (let i = 0; i + m <= n; i++) { let k = 0; for (let j = 0; j < m; j++) k = k * c + cls[i + j]; cnt[k]++; tot++; }
    let s = 0; for (const v of cnt) if (v) { const p = v / tot; s -= p * Math.log(p); }
    return s / Math.log(N);
  }

  // ---------- refined composite multiscale sample entropy ----------
  // counts of template matches of length m and m+1 (Chebyshev distance <= r)
  function matchCounts(y, m, r) {
    const n = y.length;
    let A = 0, B = 0;
    for (let i = 0; i < n - m; i++) {
      for (let j = i + 1; j < n - m; j++) {
        let k = 0;
        while (k < m && Math.abs(y[i + k] - y[j + k]) <= r) k++;
        if (k === m) { B++; if (Math.abs(y[i + m] - y[j + m]) <= r) A++; }
      }
    }
    return [A, B];
  }
  function rcmse(x, o = {}) {
    const m = o.m || 2, maxS = o.scales || 10, r = (o.r || 0.15) * sd(x);
    const out = [];
    for (let s = 1; s <= maxS; s++) {
      let A = 0, B = 0;
      for (let k = 0; k < s; k++) {
        const len = Math.floor((x.length - k) / s);
        if (len < m + 10) continue;
        const y = new Float64Array(len);
        for (let i = 0; i < len; i++) { let q = 0; for (let j = 0; j < s; j++) q += x[k + i * s + j]; y[i] = q / s; }
        const [a, b] = matchCounts(y, m, r);
        A += a; B += b;
      }
      out.push(A > 0 && B > 0 ? -Math.log(A / B) : null);
    }
    const ok = out.filter((v) => v != null);
    return { se: out, ci: ok.length === out.length ? ok.reduce((s, v) => s + v, 0) : null };
  }

  // ---------- 0-1 test for chaos ----------
  function zeroOne(x, o = {}) {
    const phi = zscore(x), n = phi.length, ncut = Math.max(5, Math.floor(n / 10)), r = rng(o.seed || 11);
    const nc = o.nc || 100, Ks = [];
    const p = new Float64Array(n + 1), q = new Float64Array(n + 1);
    let keep = null;
    for (let t = 0; t < nc; t++) {
      const c = Math.PI / 5 + r() * 3 * Math.PI / 5;
      p[0] = q[0] = 0;
      for (let j = 0; j < n; j++) { p[j + 1] = p[j] + phi[j] * Math.cos((j + 1) * c); q[j + 1] = q[j] + phi[j] * Math.sin((j + 1) * c); }
      const M = new Float64Array(ncut), xs = new Float64Array(ncut);
      for (let k = 1; k <= ncut; k++) {
        let s = 0;
        for (let j = 1; j + k <= n; j++) s += (p[j + k] - p[j]) ** 2 + (q[j + k] - q[j]) ** 2;
        M[k - 1] = s / (n - k); xs[k - 1] = k;          // E[phi] = 0 after z-scoring: no oscillatory term
      }
      Ks.push(corr(xs, M));
      if (t === 0) keep = { c, p: Array.from(p), q: Array.from(q), M: Array.from(M) };
    }
    return { K: median(Ks), Ks, example: keep };
  }

  // ---------- matrix profile (STOMP, z-normalised Euclidean) ----------
  // valid[i] = 0: subsequence i is not used (it spans an error or a break)
  function matrixProfile(x, m, valid, onProg) {
    const n = x.length, L = n - m + 1;
    if (L < 2 * m) return null;
    const mu = new Float64Array(L), sg = new Float64Array(L);
    let s = 0, ss = 0;
    for (let i = 0; i < m; i++) { s += x[i]; ss += x[i] * x[i]; }
    for (let i = 0; i < L; i++) {
      if (i > 0) { s += x[i + m - 1] - x[i - 1]; ss += x[i + m - 1] ** 2 - x[i - 1] ** 2; }
      mu[i] = s / m; sg[i] = Math.sqrt(Math.max(0, ss / m - mu[i] * mu[i]));
    }
    const ok = new Uint8Array(L);
    for (let i = 0; i < L; i++) ok[i] = (!valid || valid[i]) && sg[i] > 1e-9 ? 1 : 0;
    const P = new Float64Array(L).fill(Infinity), I = new Int32Array(L).fill(-1), excl = Math.ceil(m / 4);
    // first row of QT
    const QT = new Float64Array(L), QT0 = new Float64Array(L);
    for (let j = 0; j < L; j++) { let d = 0; for (let k = 0; k < m; k++) d += x[k] * x[j + k]; QT[j] = d; QT0[j] = d; }
    let last = Date.now();
    for (let i = 0; i < L; i++) {
      if (i > 0) {
        for (let j = L - 1; j > 0; j--) QT[j] = QT[j - 1] - x[i - 1] * x[j - 1] + x[i + m - 1] * x[j + m - 1];
        QT[0] = QT0[i];
      }
      if (!ok[i]) continue;
      // symmetric: only j > i + excl, update both ends
      for (let j = i + excl + 1; j < L; j++) {
        if (!ok[j]) continue;
        const rho = (QT[j] - m * mu[i] * mu[j]) / (m * sg[i] * sg[j]);
        const d = 2 * m * (1 - rho);
        if (d < P[i]) { P[i] = d; I[i] = j; }
        if (d < P[j]) { P[j] = d; I[j] = i; }
      }
      if (onProg && Date.now() - last > 500) { last = Date.now(); onProg(i / L); }
    }
    const norm = Math.sqrt(2 * m);
    const mp = Array.from(P, (d, i) => (ok[i] && isFinite(d) ? Math.sqrt(Math.max(0, d)) / norm : null));
    let motif = -1, discord = -1;
    for (let i = 0; i < L; i++) {
      if (mp[i] == null) continue;
      if (motif < 0 || mp[i] < mp[motif]) motif = i;
      if (discord < 0 || mp[i] > mp[discord]) discord = i;
    }
    return { m, mp, idx: Array.from(I), motif, motifPair: motif >= 0 ? I[motif] : -1, discord };
  }

  // ---------- delay embedding, simplex, S-map ----------
  function embed(x, E, tau = 1) {
    const n = x.length - (E - 1) * tau, pts = [];
    for (let i = 0; i < n; i++) { const v = new Float64Array(E); for (let k = 0; k < E; k++) v[k] = x[i + (E - 1 - k) * tau]; pts.push(v); }
    return pts;                // pts[i] ends at x[i + (E-1) tau]
  }
  function d2(a, b) { let s = 0; for (let k = 0; k < a.length; k++) s += (a[k] - b[k]) ** 2; return s; }
  // leave-one-out simplex forecast tp steps ahead; returns forecast skill rho
  function simplex(x, E, tp = 1, excl = null) {
    const z = zscore(x), pts = embed(z, E), n = pts.length - tp, end = E - 1, ex = excl ?? E;
    if (n < 3 * (E + 2)) return null;
    const pred = [], obs = [], nb = [];
    for (let i = 0; i < n; i++) {
      nb.length = 0;
      for (let j = 0; j < n; j++) {
        if (Math.abs(j - i) <= ex) continue;
        const d = d2(pts[i], pts[j]);
        if (nb.length < E + 1) { nb.push([d, j]); nb.sort((a, b) => a[0] - b[0]); } else if (d < nb[E][0]) { nb[E] = [d, j]; nb.sort((a, b) => a[0] - b[0]); }
      }
      const d0 = Math.sqrt(nb[0][0]) || 1e-12;
      let ws = 0, s = 0;
      for (const [d, j] of nb) { const w = Math.exp(-Math.sqrt(d) / d0); ws += w; s += w * z[j + end + tp]; }
      pred.push(s / ws); obs.push(z[i + end + tp]);
    }
    return corr(pred, obs);
  }
  function solve(A, b) {                    // Gaussian elimination with partial pivoting (small systems)
    const n = b.length, M = A.map((r, i) => [...r, b[i]]);
    for (let c = 0; c < n; c++) {
      let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
      if (Math.abs(M[p][c]) < 1e-12) return null;
      [M[c], M[p]] = [M[p], M[c]];
      for (let r = 0; r < n; r++) if (r !== c) { const f = M[r][c] / M[c][c]; for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]; }
    }
    return M.map((r, i) => r[n] / r[i]);
  }
  // S-map (Sugihara 1994): locally weighted linear forecast; rho(theta), theta = 0 is a global linear AR
  function smap(x, E, thetas, tp = 1) {
    const z = zscore(x), pts = embed(z, E), n = pts.length - tp, end = E - 1;
    if (n < 3 * (E + 2)) return null;
    const out = [];
    const dist = new Float64Array(n);
    for (const th of thetas) {
      const pred = [], obs = [];
      for (let i = 0; i < n; i++) {
        let dm = 0, c = 0;
        for (let j = 0; j < n; j++) { dist[j] = Math.sqrt(d2(pts[i], pts[j])); if (j !== i) { dm += dist[j]; c++; } }
        dm /= c || 1;
        const A = Array.from({ length: E + 1 }, () => new Float64Array(E + 1)), bb = new Float64Array(E + 1);
        for (let j = 0; j < n; j++) {
          if (Math.abs(j - i) <= E) continue;
          const w = Math.exp(-th * dist[j] / (dm || 1)), row = [1, ...pts[j]], y = z[j + end + tp];
          for (let a = 0; a <= E; a++) { bb[a] += w * row[a] * y; for (let b = 0; b <= E; b++) A[a][b] += w * row[a] * row[b]; }
        }
        for (let a = 0; a <= E; a++) A[a][a] += 1e-6;
        const coef = solve(A.map((r) => Array.from(r)), Array.from(bb));
        if (!coef) continue;
        const row = [1, ...pts[i]];
        pred.push(row.reduce((s, v, k) => s + v * coef[k], 0)); obs.push(z[i + end + tp]);
      }
      out.push(corr(pred, obs));
    }
    return out;
  }
  // best embedding dimension by simplex skill
  function bestE(x, Emax = 8) {
    const rho = [];
    for (let E = 1; E <= Emax; E++) rho.push(simplex(x, E));
    let b = 0; rho.forEach((v, i) => { if (v != null && (rho[b] == null || v > rho[b] + 0.005)) b = i; });
    return { E: b + 1, rho };
  }
  // predictability: simplex skill of the data against IAAFT surrogates (same spectrum,
  // same values): more skill = nonlinear, learnable structure
  function predictability(x, E, nSur, seed) {
    const r = rng(seed || 3), rho = simplex(x, E), sur = [];
    for (let k = 0; k < nSur; k++) sur.push(simplex(iaaft(x, r), E));
    const ms = mean(sur), ss = sd(sur);
    return { rho, sur, z: ss > 0 ? (rho - ms) / ss : NaN, rank: sur.filter((v) => v >= rho).length };
  }

  // ---------- convergent cross mapping ----------
  // "Y xmap X": X estimated from the shadow manifold of Y. Skill that grows with the
  // library and converges: X causally drives Y.
  function ccm(xs, ys, E, Ls, nSamp, seed) {
    const r = rng(seed || 5), zx = zscore(xs), zy = zscore(ys);
    const pts = embed(zy, E), n = pts.length, off = E - 1;
    const curve = [];
    const nb = [];
    for (const L of Ls) {
      if (L > n) break;
      const rhos = [];
      const reps = L >= n ? 1 : nSamp;
      for (let s = 0; s < reps; s++) {
        let lib;
        if (L >= n) lib = Array.from({ length: n }, (_, i) => i);
        else { const st = Math.floor(r() * (n - L + 1)); lib = Array.from({ length: L }, (_, i) => st + i); }
        const pred = [], obs = [];
        for (const i of lib) {
          nb.length = 0;
          for (const j of lib) {
            if (Math.abs(j - i) <= E) continue;
            const d = d2(pts[i], pts[j]);
            if (nb.length < E + 1) { nb.push([d, j]); nb.sort((a, b) => a[0] - b[0]); } else if (d < nb[E][0]) { nb[E] = [d, j]; nb.sort((a, b) => a[0] - b[0]); }
          }
          if (nb.length < E + 1) continue;
          const d0 = Math.sqrt(nb[0][0]) || 1e-12;
          let ws = 0, sum = 0;
          for (const [d, j] of nb) { const w = Math.exp(-Math.sqrt(d) / d0); ws += w; sum += w * zx[j + off]; }
          pred.push(sum / ws); obs.push(zx[i + off]);
        }
        if (pred.length > 5) rhos.push(corr(pred, obs));
      }
      curve.push({ L, rho: rhos.length ? mean(rhos) : null });
    }
    return curve;
  }

  // ---------- distance correlation and HSIC ----------
  function centered(n, f) {
    const A = new Float64Array(n * n), rm = new Float64Array(n);
    let gm = 0;
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) { const v = f(i, j); A[i * n + j] = v; rm[i] += v; }
    for (let i = 0; i < n; i++) { gm += rm[i]; rm[i] /= n; }
    gm /= n * n;
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) A[i * n + j] += gm - rm[i] - rm[j];
    return A;
  }
  function dotPerm(A, B, n, perm) {
    let s = 0;
    if (!perm) { for (let k = 0; k < n * n; k++) s += A[k] * B[k]; }
    else for (let i = 0; i < n; i++) { const pi = perm[i] * n; for (let j = 0; j < n; j++) s += A[i * n + j] * B[pi + perm[j]]; }
    return s / (n * n);
  }
  function dcorPair(x, y, nPerm, r) {
    const n = x.length;
    const A = centered(n, (i, j) => Math.abs(x[i] - x[j])), B = centered(n, (i, j) => Math.abs(y[i] - y[j]));
    const vx = dotPerm(A, A, n), vy = dotPerm(B, B, n), den = Math.sqrt(vx * vy) || 1;
    const v = Math.sqrt(Math.max(0, dotPerm(A, B, n)) / den);
    const perm = [];
    for (let k = 0; k < (nPerm || 0); k++) {
      const p = Array.from(shuffle(Float64Array.from({ length: n }, (_, i) => i), r));
      perm.push(Math.sqrt(Math.max(0, dotPerm(A, B, n, p)) / den));
    }
    return { v, thr: perm.length ? quantile(perm, 0.95) : null };
  }
  function hsicPair(x, y, nPerm, r) {
    const n = x.length;
    const bw = (z) => { const d = []; for (let i = 0; i < n; i += Math.max(1, Math.floor(n / 60))) for (let j = 0; j < i; j += Math.max(1, Math.floor(n / 60))) d.push(Math.abs(z[i] - z[j])); return median(d) || 1; };
    const sx = bw(x), sy = bw(y);
    const K = centered(n, (i, j) => Math.exp(-((x[i] - x[j]) ** 2) / (2 * sx * sx)));
    const L = centered(n, (i, j) => Math.exp(-((y[i] - y[j]) ** 2) / (2 * sy * sy)));
    const den = Math.sqrt(dotPerm(K, K, n) * dotPerm(L, L, n)) || 1;
    const v = dotPerm(K, L, n) / den;       // normalised HSIC (centred kernel alignment)
    const perm = [];
    for (let k = 0; k < (nPerm || 0); k++) {
      const p = Array.from(shuffle(Float64Array.from({ length: n }, (_, i) => i), r));
      perm.push(dotPerm(K, L, n, p) / den);
    }
    return { v, thr: perm.length ? quantile(perm, 0.95) : null };
  }
  // dependence of y on x over lags (lag > 0: x leads y)
  function lagDependence(x, y, maxLag, nPerm, seed) {
    const r = rng(seed || 9), out = [];
    for (let lag = -maxLag; lag <= maxLag; lag++) {
      const a = [], b = [];
      for (let i = 0; i < x.length; i++) { const j = i + lag; if (j >= 0 && j < y.length) { a.push(x[i]); b.push(y[j]); } }
      const za = zscore(a), zb = zscore(b);
      out.push({ lag, dcor: dcorPair(za, zb, lag === 0 ? nPerm : 0, r), hsic: hsicPair(za, zb, lag === 0 ? nPerm : 0, r) });
    }
    return out;
  }

  // ---------- PCMCI (partial correlation) ----------
  function residual(y, Z) {                 // OLS residual of y on the columns Z (+ intercept)
    const n = y.length, k = Z.length + 1;
    const A = Array.from({ length: k }, () => new Array(k).fill(0)), b = new Array(k).fill(0);
    for (let t = 0; t < n; t++) {
      const row = [1]; for (const z of Z) row.push(z[t]);
      for (let a = 0; a < k; a++) { b[a] += row[a] * y[t]; for (let c = 0; c < k; c++) A[a][c] += row[a] * row[c]; }
    }
    for (let a = 0; a < k; a++) A[a][a] += 1e-8 * (A[a][a] || 1);
    const coef = solve(A, b) || new Array(k).fill(0);
    const res = new Float64Array(n);
    for (let t = 0; t < n; t++) { let p = coef[0]; for (let a = 1; a < k; a++) p += coef[a] * Z[a - 1][t]; res[t] = y[t] - p; }
    return res;
  }
  function studentP(t, df) {               // two-sided p of Student's t (via the incomplete beta of Chaos? own)
    const x = df / (df + t * t);
    return ibeta(x, df / 2, 0.5);
  }
  function lgamma(z) {
    const g = 7, c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059,
      12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
    if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - lgamma(1 - z);
    z -= 1; let a = c[0]; const t = z + g + 0.5;
    for (let i = 1; i < g + 2; i++) a += c[i] / (z + i);
    return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(a);
  }
  function betacf(x, a, b) {
    let c = 1, d = 1 - (a + b) * x / (a + 1); if (Math.abs(d) < 1e-30) d = 1e-30; d = 1 / d; let h = d;
    for (let m = 1; m <= 200; m++) {
      const m2 = 2 * m; let aa = m * (b - m) * x / ((a + m2 - 1) * (a + m2));
      d = 1 + aa * d; if (Math.abs(d) < 1e-30) d = 1e-30; c = 1 + aa / c; if (Math.abs(c) < 1e-30) c = 1e-30; d = 1 / d; h *= d * c;
      aa = -(a + m) * (a + b + m) * x / ((a + m2) * (a + m2 + 1));
      d = 1 + aa * d; if (Math.abs(d) < 1e-30) d = 1e-30; c = 1 + aa / c; if (Math.abs(c) < 1e-30) c = 1e-30; d = 1 / d;
      const del = d * c; h *= del; if (Math.abs(del - 1) < 3e-12) break;
    }
    return h;
  }
  function ibeta(x, a, b) {
    if (x <= 0) return 0; if (x >= 1) return 1;
    const bt = Math.exp(lgamma(a + b) - lgamma(a) - lgamma(b) + a * Math.log(x) + b * Math.log(1 - x));
    return x < (a + 1) / (a + b + 2) ? bt * betacf(x, a, b) / a : 1 - bt * betacf(1 - x, b, a) / b;
  }
  function parcorr(x, y, Z) {
    const rx = Z.length ? residual(x, Z) : x, ry = Z.length ? residual(y, Z) : y;
    const v = corr(rx, ry), df = x.length - 2 - Z.length;
    const t = v * Math.sqrt(df / Math.max(1e-12, 1 - v * v));
    return { v, p: df > 0 ? studentP(Math.abs(t), df) : 1 };
  }
  // data: [series...] (z-scored inside), names; links (i, tau) -> j with tau >= 1
  function pcmci(data, o = {}) {
    const N = data.length, T = data[0].length, tm = o.tauMax || 5, aPC = o.alphaPC ?? 0.2, alpha = o.alpha ?? 0.01, maxC = o.maxConds ?? 4;
    const Z = data.map((d) => zscore(d));
    const rows = T - tm;
    const lagged = (i, tau) => Z[i].subarray(tm - tau, T - tau);   // X^i_{t - tau}, t = tm .. T-1
    const key = (i, tau) => i * 100 + tau;
    const parents = [];
    // PC1: condition selection
    for (let j = 0; j < N; j++) {
      const y = lagged(j, 0);
      let cand = [];
      for (let i = 0; i < N; i++) for (let tau = 1; tau <= tm; tau++) cand.push({ i, tau, s: Infinity });
      for (let p = 0; p <= maxC; p++) {
        if (cand.length - 1 < p) break;
        const keep = [];
        for (const c of cand) {
          const conds = cand.filter((d) => d !== c).sort((a, b) => b.s - a.s).slice(0, p);
          const r = parcorr(lagged(c.i, c.tau), y, conds.map((d) => lagged(d.i, d.tau)));
          c.s = Math.min(c.s, Math.abs(r.v));
          if (r.p <= aPC) keep.push(c);
        }
        cand = keep.sort((a, b) => b.s - a.s);
      }
      parents.push(cand);
    }
    // MCI
    const links = [];
    for (let j = 0; j < N; j++) {
      const y = lagged(j, 0);
      for (let i = 0; i < N; i++) for (let tau = 1; tau <= tm; tau++) {
        const cy = parents[j].filter((d) => !(d.i === i && d.tau === tau));
        const cx = parents[i].slice(0, 3).map((d) => ({ i: d.i, tau: d.tau + tau })).filter((d) => d.tau <= tm && !cy.some((e) => e.i === d.i && e.tau === d.tau) && !(d.i === i && d.tau === tau));
        const conds = [...cy, ...cx].map((d) => lagged(d.i, d.tau));
        const r = parcorr(lagged(i, tau), y, conds);
        links.push({ from: i, to: j, tau, v: r.v, p: r.p, sig: r.p <= alpha });
      }
    }
    void key; void rows;
    return { links, parents: parents.map((ps) => ps.map((d) => ({ i: d.i, tau: d.tau }))), alpha, tauMax: tm };
  }

  // ---------- SINDy for the one-step map ----------
  // state u = RR_n, v = RR_{n-1} [, w = resp_n], z-scored; target RR_{n+1}.
  // Library: polynomials up to degree 2. STLSQ (sequential thresholded least squares).
  function sindy(rr, resp, o = {}) {
    const lam = o.threshold ?? 0.05, ridge = o.ridge ?? 1e-3;
    const z = zscore(rr), w = resp ? zscore(resp) : null;
    const names = w ? ["u", "v", "w"] : ["u", "v"];
    const feats = [{ name: "1", f: () => 1 }];
    names.forEach((a, ia) => feats.push({ name: a, f: (s) => s[ia] }));
    names.forEach((a, ia) => names.forEach((b, ib) => { if (ib >= ia) feats.push({ name: a === b ? `${a}²` : `${a}·${b}`, f: (s) => s[ia] * s[ib] }); }));
    const X = [], Y = [];
    for (let n = 1; n + 1 < z.length; n++) {
      const s = w ? [z[n], z[n - 1], w[n]] : [z[n], z[n - 1]];
      X.push(feats.map((ft) => ft.f(s))); Y.push(z[n + 1]);
    }
    const nTr = Math.floor(0.7 * X.length);
    const fit = (active) => {
      const k = active.length, A = Array.from({ length: k }, () => new Array(k).fill(0)), b = new Array(k).fill(0);
      for (let t = 0; t < nTr; t++) for (let a = 0; a < k; a++) { b[a] += X[t][active[a]] * Y[t]; for (let c = 0; c < k; c++) A[a][c] += X[t][active[a]] * X[t][active[c]]; }
      for (let a = 0; a < k; a++) A[a][a] += ridge * nTr;
      return solve(A, b) || new Array(k).fill(0);
    };
    let active = feats.map((_, i) => i), coef = fit(active);
    for (let it = 0; it < 10; it++) {
      const keep = active.filter((_, a) => Math.abs(coef[a]) >= lam);
      if (keep.length === active.length || !keep.length) break;
      active = keep; coef = fit(active);
    }
    const r2 = (a0, a1, act, cf) => {
      let ss = 0, st = 0; const m = mean(Y.slice(a0, a1));
      for (let t = a0; t < a1; t++) { let p = 0; act.forEach((f, a) => { p += cf[a] * X[t][f]; }); ss += (Y[t] - p) ** 2; st += (Y[t] - m) ** 2; }
      return 1 - ss / (st || 1);
    };
    // linear reference: the same inputs, linear terms only
    const lin = feats.map((f, i) => i).filter((i) => i <= names.length);
    const savedActive = active;
    active = lin; const clin = fit(lin);
    active = savedActive;
    return {
      terms: active.map((f, a) => ({ name: feats[f].name, c: coef[a] })),
      r2Train: r2(0, nTr, active, coef), r2Test: r2(nTr, X.length, active, coef),
      r2TestLinear: r2(nTr, X.length, lin, clin), vars: w ? "u = RR(n), v = RR(n−1), w = resp(n)" : "u = RR(n), v = RR(n−1)",
      nLib: feats.length,
    };
  }

  // ---------- Hankel DMD ----------
  function jacobiEig(S) {                  // symmetric eigen-decomposition: {vals, vecs (columns)}
    const n = S.length, A = S.map((r) => Float64Array.from(r)), V = Array.from({ length: n }, (_, i) => { const r = new Float64Array(n); r[i] = 1; return r; });
    for (let sweep = 0; sweep < 60; sweep++) {
      let off = 0; for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) off += A[i][j] ** 2;
      if (off < 1e-20) break;
      for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) {
        if (Math.abs(A[p][q]) < 1e-300) continue;
        const th = (A[q][q] - A[p][p]) / (2 * A[p][q]), t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1));
        const c = 1 / Math.sqrt(t * t + 1), s = t * c;
        for (let k = 0; k < n; k++) { const a = A[k][p], b = A[k][q]; A[k][p] = c * a - s * b; A[k][q] = s * a + c * b; }
        for (let k = 0; k < n; k++) { const a = A[p][k], b = A[q][k]; A[p][k] = c * a - s * b; A[q][k] = s * a + c * b; }
        for (let k = 0; k < n; k++) { const a = V[k][p], b = V[k][q]; V[k][p] = c * a - s * b; V[k][q] = s * a + c * b; }
      }
    }
    return { vals: A.map((r, i) => r[i]), vecs: V };
  }
  // eigenvalues of a real square matrix (Hessenberg + shifted QR, Numerical Recipes hqr)
  function eigReal(M) {
    const n = M.length, a = M.map((r) => Float64Array.from(r));
    for (let m = 1; m < n - 1; m++) {            // reduce to Hessenberg (elmhes)
      let x = 0, i = m;
      for (let j = m; j < n; j++) if (Math.abs(a[j][m - 1]) > Math.abs(x)) { x = a[j][m - 1]; i = j; }
      if (i !== m) { [a[i], a[m]] = [a[m], a[i]]; for (let j = 0; j < n; j++) { const t = a[j][i]; a[j][i] = a[j][m]; a[j][m] = t; } }
      if (x) for (i = m + 1; i < n; i++) {
        let y = a[i][m - 1];
        if (y) { y /= x; a[i][m - 1] = y; for (let j = m; j < n; j++) a[i][j] -= y * a[m][j]; for (let j = 0; j < n; j++) a[j][m] += y * a[j][i]; }
      }
    }
    for (let i = 2; i < n; i++) for (let j = 0; j < i - 1; j++) a[i][j] = 0;
    const wr = new Float64Array(n), wi = new Float64Array(n);
    let anorm = 0; for (let i = 0; i < n; i++) for (let j = Math.max(i - 1, 0); j < n; j++) anorm += Math.abs(a[i][j]);
    let nn = n - 1, t = 0;
    while (nn >= 0) {
      let its = 0, l;
      do {
        for (l = nn; l >= 1; l--) { const s = Math.abs(a[l - 1][l - 1]) + Math.abs(a[l][l]) || anorm; if (Math.abs(a[l][l - 1]) + s === s) { a[l][l - 1] = 0; break; } }
        const x = a[nn][nn];
        if (l === nn) { wr[nn] = x + t; wi[nn--] = 0; }
        else {
          const y = a[nn - 1][nn - 1], w = a[nn][nn - 1] * a[nn - 1][nn];
          if (l === nn - 1) {
            const p = 0.5 * (y - x), q = p * p + w, z = Math.sqrt(Math.abs(q));
            const xx = x + t;
            if (q >= 0) { const zz = p + (p >= 0 ? z : -z); wr[nn - 1] = wr[nn] = xx + zz; if (zz) wr[nn] = xx - w / zz; wi[nn - 1] = wi[nn] = 0; }
            else { wr[nn - 1] = wr[nn] = xx + p; wi[nn - 1] = -(wi[nn] = z); }
            nn -= 2;
          } else {
            if (its === 60) return null;
            let xx = x, yy = y, ww = w;
            if (its === 10 || its === 20) {
              t += xx; for (let i = 0; i <= nn; i++) a[i][i] -= xx;
              const s = Math.abs(a[nn][nn - 1]) + Math.abs(a[nn - 1][nn - 2]);
              yy = xx = 0.75 * s; ww = -0.4375 * s * s;
            }
            ++its;
            let m, p, q, r, z;
            for (m = nn - 2; m >= l; m--) {
              z = a[m][m]; r = xx - z; const s = yy - z;
              p = (r * s - ww) / a[m + 1][m] + a[m][m + 1]; q = a[m + 1][m + 1] - z - r - s; r = a[m + 2][m + 1];
              const sc = Math.abs(p) + Math.abs(q) + Math.abs(r); p /= sc; q /= sc; r /= sc;
              if (m === l) break;
              const u = Math.abs(a[m][m - 1]) * (Math.abs(q) + Math.abs(r)), v = Math.abs(p) * (Math.abs(a[m - 1][m - 1]) + Math.abs(z) + Math.abs(a[m + 1][m + 1]));
              if (u + v === v) break;
            }
            for (let i = m + 2; i <= nn; i++) { a[i][i - 2] = 0; if (i !== m + 2) a[i][i - 3] = 0; }
            for (let k = m; k <= nn - 1; k++) {
              if (k !== m) { p = a[k][k - 1]; q = a[k + 1][k - 1]; r = 0; if (k !== nn - 1) r = a[k + 2][k - 1]; xx = Math.abs(p) + Math.abs(q) + Math.abs(r); if (xx) { p /= xx; q /= xx; r /= xx; } }
              const s = (p >= 0 ? 1 : -1) * Math.sqrt(p * p + q * q + r * r);
              if (s) {
                if (k === m) { if (l !== m) a[k][k - 1] = -a[k][k - 1]; } else a[k][k - 1] = -s * xx;
                p += s; xx = p / s; yy = q / s; z = r / s; q /= p; r /= p;
                for (let j = k; j <= nn; j++) { p = a[k][j] + q * a[k + 1][j]; if (k !== nn - 1) { p += r * a[k + 2][j]; a[k + 2][j] -= p * z; } a[k + 1][j] -= p * yy; a[k][j] -= p * xx; }
                const mmin = nn < k + 3 ? nn : k + 3;
                for (let i = l; i <= mmin; i++) { p = xx * a[i][k] + yy * a[i][k + 1]; if (k !== nn - 1) { p += z * a[i][k + 2]; a[i][k + 2] -= p * r; } a[i][k + 1] -= p * q; a[i][k] -= p; }
              }
            }
          }
        }
      } while (l < nn - 1);
    }
    return Array.from(wr, (re, i) => ({ re, im: wi[i] }));
  }
  // rows: one or more beat series (z-scored); d delays each; rank r. Returns the
  // eigenvalues with frequency (cycles / beat) and the share of variance the rank keeps.
  function dmd(series, d, rank) {
    const Z = series.map((s) => zscore(s)), n = Z[0].length - d;
    if (n < 4 * d) return null;
    const rows = [];
    for (const z of Z) for (let k = 0; k < d; k++) rows.push(z.subarray(k, k + n + 1));
    const R = rows.length;
    const X = (i, t) => rows[i][t], Y = (i, t) => rows[i][t + 1];
    const XXt = Array.from({ length: R }, () => new Float64Array(R)), YXt = Array.from({ length: R }, () => new Float64Array(R));
    for (let i = 0; i < R; i++) for (let j = 0; j < R; j++) { let s = 0, q = 0; for (let t = 0; t < n; t++) { s += X(i, t) * X(j, t); q += Y(i, t) * X(j, t); } XXt[i][j] = s; YXt[i][j] = q; }
    const { vals, vecs } = jacobiEig(XXt);
    const order = vals.map((v, i) => i).sort((a, b) => vals[b] - vals[a]);
    const r = Math.min(rank, R), tot = vals.reduce((s, v) => s + Math.max(0, v), 0);
    const U = order.slice(0, r).map((k) => Float64Array.from(vecs, (row) => row[k]));     // r vectors of length R
    const s2 = order.slice(0, r).map((k) => Math.max(1e-12, vals[k]));
    // A~ = U^T (Y X^T) U S^-2
    const At = Array.from({ length: r }, () => new Array(r).fill(0));
    for (let a = 0; a < r; a++) for (let b = 0; b < r; b++) {
      let s = 0;
      for (let i = 0; i < R; i++) { let q = 0; for (let j = 0; j < R; j++) q += YXt[i][j] * U[b][j]; s += U[a][i] * q; }
      At[a][b] = s / s2[b];
    }
    const ev = eigReal(At);
    if (!ev) return null;
    return {
      eig: ev.map((e) => ({ ...e, mod: Math.hypot(e.re, e.im), f: Math.abs(Math.atan2(e.im, e.re)) / (2 * Math.PI) })),
      kept: order.slice(0, r).reduce((s, k) => s + Math.max(0, vals[k]), 0) / (tot || 1), rank: r, delays: d,
    };
  }

  // ---------- persistent homology (Vietoris-Rips, H0 and H1) ----------
  function maxmin(pts, k, seed) {
    const n = pts.length, sel = [Math.floor(rng(seed || 1)() * n)], dmin = new Float64Array(n).fill(Infinity);
    while (sel.length < Math.min(k, n)) {
      const last = pts[sel[sel.length - 1]];
      let best = -1;
      for (let i = 0; i < n; i++) { const d = d2(pts[i], last); if (d < dmin[i]) dmin[i] = d; if (best < 0 || dmin[i] > dmin[best]) best = i; }
      sel.push(best);
    }
    return sel.map((i) => pts[i]);
  }
  function persistence(points) {
    const n = points.length, D = [];
    for (let i = 0; i < n; i++) { D.push(new Float64Array(n)); for (let j = 0; j < n; j++) D[i][j] = Math.sqrt(d2(points[i], points[j])); }
    // enclosing radius: beyond it the complex is a cone, no H1 lives past it
    let enc = Infinity; for (let i = 0; i < n; i++) { let m = 0; for (let j = 0; j < n; j++) if (D[i][j] > m) m = D[i][j]; if (m < enc) enc = m; }
    const edges = [];
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) if (D[i][j] <= enc) edges.push([D[i][j], i, j]);
    edges.sort((a, b) => a[0] - b[0]);
    const eid = new Map(); edges.forEach((e, k) => eid.set(e[1] * n + e[2], k));
    // H0 by union-find; negative edges kill components
    const par = Int32Array.from({ length: n }, (_, i) => i), find = (a) => { while (par[a] !== a) a = par[a] = par[par[a]]; return a; };
    const h0 = [], neg = new Uint8Array(edges.length);
    edges.forEach((e, k) => { const a = find(e[1]), b = find(e[2]); if (a !== b) { par[a] = b; h0.push([0, e[0]]); neg[k] = 1; } });
    // triangles with diameter <= enc, as columns of edge indices
    const tris = [];
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
      if (D[i][j] > enc) continue;
      for (let k = j + 1; k < n; k++) {
        const dm = Math.max(D[i][j], D[i][k], D[j][k]);
        if (dm > enc) continue;
        tris.push([dm, eid.get(i * n + j), eid.get(i * n + k), eid.get(j * n + k)]);
      }
    }
    tris.sort((a, b) => a[0] - b[0] || Math.max(a[1], a[2], a[3]) - Math.max(b[1], b[2], b[3]));
    const pivotOf = new Map(), h1 = [];
    for (let c = 0; c < tris.length; c++) {
      let col = [tris[c][1], tris[c][2], tris[c][3]].sort((a, b) => b - a);   // descending, col[0] = low
      while (col.length) {
        const low = col[0];
        const other = pivotOf.get(low);
        if (other === undefined) break;
        // col ^= other (both sorted descending)
        const out = []; let i = 0, j = 0;
        while (i < col.length || j < other.length) {
          if (j >= other.length || (i < col.length && col[i] > other[j])) out.push(col[i++]);
          else if (i >= col.length || other[j] > col[i]) out.push(other[j++]);
          else { i++; j++; }
        }
        col = out;
      }
      if (col.length) {
        pivotOf.set(col[0], col);
        const b = edges[col[0]][0], d = tris[c][0];
        if (d > b) h1.push([b, d]);
      }
    }
    // positive edges never killed: H1 classes alive at the enclosing radius
    edges.forEach((e, k) => { if (!neg[k] && !pivotOf.has(k) && enc > e[0]) { /* killed by cone beyond enc */ h1.push([e[0], enc]); } });
    const maxPers = h1.reduce((m, [b, d]) => Math.max(m, d - b), 0);
    return { h0, h1, enc, maxPers, scale: enc };
  }
  // H1 persistence of the delay embedding against IAAFT surrogates
  // delay for the embedding: where the autocorrelation first falls below 1/e (1 .. 10)
  function autoTau(x) {
    const z = zscore(x), n = z.length;
    for (let k = 1; k <= 10; k++) {
      let s = 0; for (let i = k; i < n; i++) s += z[i] * z[i - k];
      if (s / (n - 1) < 1 / Math.E) return k;
    }
    return 10;
  }
  function topology(x, E, nLand, nSur, seed, tau) {
    const r = rng(seed || 21), tu = tau || autoTau(x);
    const run = (s) => { const z = zscore(s), lm = maxmin(embed(z, E, tu), nLand, 1); const p = persistence(lm); return { p, lm }; };
    const main = run(x), sur = [];
    for (let k = 0; k < nSur; k++) sur.push(run(iaaft(x, r)).p.maxPers / 1);
    const ms = mean(sur), ss = sd(sur);
    return { ...main.p, tau: tu, E, landmarks: main.lm.map((v) => Array.from(v)), sur, z: ss > 0 ? (main.p.maxPers - ms) / ss : NaN };
  }

  const Dyn = { rng, zscore, corr, mean, sd, median, shuffle, iaaft, dft, hvg, hvgDegrees, LN15, ordinal, patternCounts, dispEn, rcmse,
                zeroOne, matrixProfile, embed, autoTau, simplex, smap, bestE, predictability, ccm, lagDependence, dcorPair, hsicPair, parcorr,
                pcmci, sindy, dmd, eigReal, jacobiEig, persistence, topology, maxmin };
  if (typeof module !== "undefined" && module.exports) module.exports = Dyn;
  else root.Dyn = Dyn;
})(typeof self !== "undefined" ? self : typeof window !== "undefined" ? window : this);
