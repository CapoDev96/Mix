/* Analysis of one song, off the interface thread.
   In: mono sound, downsampled (about 11 kHz). Out: bpm, beat grid, energy, waveform overview. */

onmessage = e => {
  const { id, samples, sr } = e.data;
  try { postMessage({ id, analysis: analyse(samples, sr) }); }
  catch (err) { postMessage({ id, error: String(err && err.message || err) }); }
};

function median(t) {
  if (!t.length) return 0;
  const s = Array.from(t).sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}
function mean(t, i0, i1) {
  i0 = Math.max(0, Math.floor(i0)); i1 = Math.min(t.length, Math.ceil(i1));
  if (i1 <= i0) return 0;
  let s = 0;
  for (let i = i0; i < i1; i++) s += t[i];
  return s / (i1 - i0);
}

function analyse(x, sr) {
  const n = x.length, duration = n / sr;

  // ---- bass band: one-pole low-pass, about 150 Hz
  const a = Math.exp(-2 * Math.PI * 150 / sr);
  const low = new Float32Array(n);
  let y = 0;
  for (let i = 0; i < n; i++) { y = (1 - a) * x[i] + a * y; low[i] = y; }

  // ---- waveform overview (1600 columns): amplitude + share of bass
  const NB = 1600, amp = new Float32Array(NB), bassShare = new Uint8Array(NB);
  let maxA = 0, sum2 = 0;
  for (let b = 0; b < NB; b++) {
    const i0 = Math.floor(b * n / NB), i1 = Math.max(i0 + 1, Math.floor((b + 1) * n / NB));
    let m = 0, et = 0, eb = 0;
    for (let i = i0; i < i1 && i < n; i++) {
      const v = x[i], av = v < 0 ? -v : v;
      if (av > m) m = av;
      et += v * v; eb += low[i] * low[i];
    }
    amp[b] = m; sum2 += et;
    if (m > maxA) maxA = m;
    bassShare[b] = et > 0 ? Math.round(Math.min(1, eb / et * 1.8) * 255) : 0;
  }
  const rms = Math.sqrt(sum2 / Math.max(1, n));
  const ampQ = Array.from(amp, v => Math.round(v / (maxA || 1) * 255));

  // ---- energy envelope: 4 values per second
  const hopE = Math.max(1, Math.round(sr / 4)), env = [];
  for (let i = 0; i + hopE <= n; i += hopE) {
    let s = 0;
    for (let j = i; j < i + hopE; j++) s += x[j] * x[j];
    env.push(Math.sqrt(s / hopE));
  }

  // ---- onsets: rise of energy, full band + bass (the kick drum counts double)
  const hop = 128, fps = sr / hop, nf = Math.floor(n / hop);
  const o = new Float32Array(nf);
  let pe = 0, pb = 0;
  for (let f = 0; f < nf; f++) {
    let e1 = 0, e2 = 0;
    for (let i = f * hop, fin = i + hop; i < fin; i++) { e1 += x[i] * x[i]; e2 += low[i] * low[i]; }
    const l1 = Math.log(1 + 1000 * e1 / hop), l2 = Math.log(1 + 1000 * e2 / hop);
    o[f] = f ? Math.max(0, l1 - pe) + 1.6 * Math.max(0, l2 - pb) : 0;
    pe = l1; pb = l2;
  }
  // remove the local mean (about 0.4 s) to keep only the hits
  const w = Math.max(3, Math.round(fps * 0.4));
  const cum = new Float64Array(nf + 1);
  for (let f = 0; f < nf; f++) cum[f + 1] = cum[f] + o[f];
  const od = new Float32Array(nf);
  for (let f = 0; f < nf; f++) {
    const i0 = Math.max(0, f - w), i1 = Math.min(nf, f + w + 1);
    od[f] = Math.max(0, o[f] - (cum[i1] - cum[i0]) / (i1 - i0));
  }

  // ---- rough tempo: autocorrelation, with a soft preference around 122 bpm
  const lagMin = Math.floor(fps * 60 / 200), lagMax = Math.ceil(fps * 60 / 60);
  const ac = new Float32Array(lagMax + 2);
  for (let l = lagMin; l <= lagMax + 1; l++) {
    let s = 0;
    for (let f = 0; f + l < nf; f++) s += od[f] * od[f + l];
    ac[l] = s / Math.max(1, nf - l);
  }
  let bestLag = lagMin, scoreMax = -1;
  for (let l = lagMin + 1; l <= lagMax; l++) {
    const bpm = 60 * fps / l;
    const weight = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 122) / 0.8, 2));
    const s = ac[l] * weight;
    if (s > scoreMax) { scoreMax = s; bestLag = l; }
  }
  const y0 = ac[bestLag - 1], y1 = ac[bestLag], y2 = ac[bestLag + 1];
  const shift = (y0 - 2 * y1 + y2) !== 0 ? 0.5 * (y0 - y2) / (y0 - 2 * y1 + y2) : 0;
  let bpm0 = 60 * fps / (bestLag + Math.max(-0.5, Math.min(0.5, shift)));
  while (bpm0 < 78) bpm0 *= 2;
  while (bpm0 >= 168) bpm0 /= 2;

  // ---- refine: comb over the whole song, tempo and phase
  let best = { score: -1, bpm: bpm0, ph: 0 };
  const startF = Math.floor(nf * 0.04), endF = Math.floor(nf * 0.96);
  for (let bpm = bpm0 - 2; bpm <= bpm0 + 2.0001; bpm += 0.02) {
    const p = fps * 60 / bpm;
    for (let ph = 0; ph < p; ph += 0.5) {
      let s = 0, k = 0;
      for (let t = startF + ph; t < endF - 1; t += p) {
        const i = t | 0, fr = t - i;
        s += od[i] * (1 - fr) + od[i + 1] * fr; k++;
      }
      s /= Math.max(1, k);
      if (s > best.score) best = { score: s, bpm, ph: startF + ph };
    }
  }
  let avg = 0;
  for (let f = startF; f < endF; f++) avg += od[f];
  avg /= Math.max(1, endF - startF);
  const conf = Math.max(0, Math.min(1, (best.score / (avg || 1e-9) - 1) / 2.5));

  const period = 60 / best.bpm;
  let beat0 = (best.ph * hop) / sr;
  beat0 = beat0 - Math.floor(beat0 / period) * period;   // first beat >= 0

  // ---- first beat of the bar: the one of the 4 that carries the most bass
  const barScore = [0, 0, 0, 0];
  for (let k = 0, t = beat0; t < duration; k++, t += period) {
    const f = Math.round(t * fps);
    let s = 0;
    for (let j = f - 2; j <= f + 2; j++) if (j > 0 && j < nf) {
      const i = j * hop;
      s += Math.abs(low[i]) + Math.abs(low[Math.min(n - 1, i + hop / 2)]);
    }
    barScore[k % 4] += s;
  }
  const q = barScore.indexOf(Math.max(...barScore));
  const bar0 = beat0 + q * period;

  // ---- intro / outro: where the energy settles and where it drops
  const smooth = [], L = 16;   // 4 s
  for (let i = 0; i < env.length; i++) smooth.push(mean(env, i - L / 2, i + L / 2));
  const maxE = Math.max(1e-9, ...env);
  const med = median(smooth.filter(v => v > 0.05 * maxE)) || 1e-9;
  const threshold = 0.62 * med;
  let introEnd = 0, outroStart = duration;
  for (let i = 0; i < smooth.length; i++) if (smooth[i] >= threshold) { introEnd = i / 4; break; }
  for (let i = smooth.length - 1; i >= 0; i--) if (smooth[i] >= threshold) { outroStart = i / 4; break; }
  let firstSound = 0, lastSound = duration;
  for (let i = 0; i < env.length; i++) if (env[i] > 0.03 * maxE) { firstSound = i / 4; break; }
  for (let i = env.length - 1; i >= 0; i--) if (env[i] > 0.03 * maxE) { lastSound = Math.min(duration, (i + 1) / 4); break; }
  const introEnergy = mean(env, firstSound * 4, firstSound * 4 + 60) / med;
  const outroEnergy = mean(env, lastSound * 4 - 80, lastSound * 4) / med;
  const fadesOut = mean(env, lastSound * 4 - 24, lastSound * 4) / med < 0.45;

  // energy second by second (0..255), for the energy bar in the list
  const perSecond = [];
  for (let i = 0; i < env.length; i += 4) perSecond.push(Math.round(Math.min(1, mean(env, i, i + 4) / maxE) * 255));

  const r2 = v => Math.round(v * 100) / 100;
  return {
    v: 2, duration: r2(duration), bpm: r2(best.bpm), bar0: Math.round(bar0 * 1000) / 1000, conf: r2(conf),
    rms: Math.round(rms * 10000) / 10000, introEnd: r2(introEnd), outroStart: r2(outroStart),
    firstSound: r2(firstSound), lastSound: r2(lastSound), introEnergy: r2(introEnergy), outroEnergy: r2(outroEnergy),
    fadesOut, amp: ampQ, bass: Array.from(bassShare), energy: perSecond
  };
}
