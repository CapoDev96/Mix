'use strict';
/* mix: two decks, saved transitions, the best one picked for you, a visualizer and karaoke lyrics.
   All the sound goes through Web Audio. Texts come from ui/i18n/<code>.json through t(). */

// =================================================================== helpers
const $ = s => document.querySelector(s);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fold = s => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const clock = s => {
  if (!isFinite(s)) return '0:00';
  s = Math.max(0, s);
  return Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
};
const TOKEN = window.TOKEN;
async function api(name, d = {}) {
  const r = await fetch(`/api/${name}?t=${TOKEN}`, { method: 'POST', body: JSON.stringify(d) });
  return r.json();
}

// =================================================================== interface language
const I18N = window.I18N || {};
const UI_NAMES = { en: 'English', fr: 'Français', nl: 'Nederlands', de: 'Deutsch', es: 'Español',
  it: 'Italiano', pt: 'Português', pl: 'Polski', uk: 'Українська', nb: 'Norsk' };
const UI_CODES = Object.keys(I18N);
const cfg = Object.assign({ ui_language: 'en', lyrics: true, lyrics_model: 'large-v3-turbo', normalize: true,
  stage_lyrics: true, visualizer: 'spectrum', transition: 'bass_swap', beats: 32, best: true }, window.SETTINGS || {});
let uiLang = UI_CODES.includes(cfg.ui_language) ? cfg.ui_language : (UI_CODES.includes('en') ? 'en' : UI_CODES[0] || 'en');

const intlCache = new Map();
function intl(kind, locale, options) {
  const k = kind + '|' + locale + '|' + JSON.stringify(options || {});
  if (!intlCache.has(k)) {
    let v = null;
    try { v = new Intl[kind](locale, options); } catch (e) { try { v = new Intl[kind]('en', options); } catch (e2) { /* none */ } }
    intlCache.set(k, v);
  }
  return intlCache.get(k);
}
function pick(dict, key, n, locale) {
  if (!dict) return undefined;
  if (n !== undefined && dict[key + '.other'] !== undefined) {
    const rules = intl('PluralRules', locale), form = rules ? rules.select(n) : 'other';
    return dict[key + '.' + form] !== undefined ? dict[key + '.' + form] : dict[key + '.other'];
  }
  return dict[key];
}
function template(key, vars) {
  const n = typeof vars.n === 'number' ? vars.n : undefined;
  let s = pick(I18N[uiLang], key, n, uiLang);
  if (s === undefined) s = pick(I18N.en, key, n, 'en');
  return s === undefined ? key : String(s);
}
/** The text of `key` in the interface language; {name} placeholders are filled from `vars`.
    Plural forms are the keys "<key>.one", "<key>.few", "<key>.many", "<key>.other", chosen by vars.n. */
function t(key, vars = {}) {
  return template(key, vars).replace(/\{(\w+)\}/g, (m, k) => k in vars ? String(vars[k]) : m);
}
/** Same as t(), as HTML, with the values in bold. */
function tHtml(key, vars = {}) {
  return template(key, vars).split(/(\{\w+\})/).map(part => {
    const m = part.match(/^\{(\w+)\}$/);
    return m && m[1] in vars ? '<b>' + esc(vars[m[1]]) + '</b>' : esc(part);
  }).join('');
}
const languageName = code => {
  const d = intl('DisplayNames', uiLang, { type: 'language', fallback: 'none' });
  try { return (d && d.of(code)) || code; } catch (e) { return code; }
};
function translatePage() {
  document.documentElement.lang = uiLang;
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of document.querySelectorAll('[data-i18n-placeholder]')) el.placeholder = t(el.dataset.i18nPlaceholder);
  for (const el of document.querySelectorAll('[data-i18n-title]')) el.title = t(el.dataset.i18nTitle);
  for (const el of document.querySelectorAll('[data-i18n-aria]')) el.setAttribute('aria-label', t(el.dataset.i18nAria));
}

// =================================================================== toasts
function toast(text, { error = false, action = null, duration = 4200 } = {}) {
  const b = document.createElement('div');
  b.className = 'toast' + (error ? ' error' : '');
  b.textContent = text;
  if (action) {
    const l = document.createElement('button');
    l.className = 'link'; l.textContent = action[0];
    l.onclick = () => { action[1](); b.remove(); };
    b.appendChild(l);
  }
  $('#toasts').appendChild(b);
  while ($('#toasts').children.length > 4) $('#toasts').firstChild.remove();
  setTimeout(() => b.remove(), duration);
}
/** "Artist - Title" → [title, artist]. */
function splitName(name) {
  const i = name.indexOf(' - ');
  if (i > 0) return [name.slice(i + 3).trim(), name.slice(0, i).trim()];
  return [name, ''];
}

// =================================================================== audio graph
const ctx = new AudioContext({ latencyHint: 'playback' });
const wake = () => { if (ctx.state !== 'running') ctx.resume(); };
addEventListener('pointerdown', wake, true);
addEventListener('keydown', wake, true);
const latency = () => (ctx.outputLatency || 0) + (ctx.baseLatency || 0);

const bus = ctx.createGain();
const limiter = ctx.createDynamicsCompressor();
limiter.threshold.value = -4; limiter.knee.value = 3; limiter.ratio.value = 16;
limiter.attack.value = 0.003; limiter.release.value = 0.2;
const masterGain = ctx.createGain(); masterGain.gain.value = 0.92;
const analyser = ctx.createAnalyser();
analyser.fftSize = 4096; analyser.smoothingTimeConstant = 0.8;
analyser.minDecibels = -90; analyser.maxDecibels = -12;
const recordOut = ctx.createMediaStreamDestination();
bus.connect(limiter).connect(masterGain);
masterGain.connect(analyser).connect(ctx.destination);
masterGain.connect(recordOut);

function impulse(sec = 3.4, decay = 2.8) {
  const n = Math.floor(ctx.sampleRate * sec), b = ctx.createBuffer(2, n, ctx.sampleRate);
  for (let c = 0; c < 2; c++) {
    const d = b.getChannelData(c);
    for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / n, decay);
  }
  return b;
}
const reverb = ctx.createConvolver();
reverb.buffer = impulse();
const reverbOut = ctx.createGain(); reverbOut.gain.value = 0.9;
reverb.connect(reverbOut).connect(bus);
const noise = (() => {
  const b = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate), d = b.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  return b;
})();

// knob values → parameters (EQ: -1 = kill at -26 dB, +1 = +6 dB; filter: -1 low-pass … +1 high-pass)
const dB = v => v < 0 ? v * 26 : v * 6;
const knobOfDb = d => d < 0 ? d / 26 : d / 6;
function filterFreqs(v) {
  if (v < -0.02) return { lp: 20000 * Math.pow(70 / 20000, -v), hp: 10 };
  if (v > 0.02) return { lp: 20000, hp: 10 * Math.pow(600, v) };
  return { lp: 20000, hp: 10 };
}
function knobOfFreqs(lp, hp) {
  if (lp < 19000) return -Math.log(lp / 20000) / Math.log(20000 / 70);
  if (hp > 11) return Math.log(hp / 10) / Math.log(600);
  return 0;
}
const trimOf = a => cfg.normalize && a && a.rms > 0 ? clamp(0.2 / a.rms, 0.55, 1.8) : 1;

// =================================================================== deck
class Deck {
  constructor(key) {
    this.key = key;
    this.track = null; this.buffer = null; this.analysis = null; this.zoom = null; this.overview = null;
    this.src = null; this.srcGain = null; this.playing = false;
    this.offset = 0; this.t0 = 0; this.rate = 1; this.trim = 1;
    this.auto = false; this.manual = false; this.glide = null; this.loading = null;
    this.knob = { low: 0, mid: 0, high: 0, filter: 0, vol: 0.9 };
    const gain = () => ctx.createGain();
    const biquad = (type, f, q = 0.7) => { const b = ctx.createBiquadFilter(); b.type = type; b.frequency.value = f; b.Q.value = q; return b; };
    this.input = gain();
    this.low = biquad('lowshelf', 220); this.mid = biquad('peaking', 1100, 0.8); this.high = biquad('highshelf', 3200);
    this.lp = biquad('lowpass', 20000, 0.8); this.hp = biquad('highpass', 10, 0.8);
    this.pre = gain(); this.trans = gain(); this.vol = gain(); this.xf = gain();
    this.input.connect(this.low).connect(this.mid).connect(this.high).connect(this.lp).connect(this.hp)
      .connect(this.pre).connect(this.trans).connect(this.vol).connect(this.xf).connect(bus);
    this.meter = ctx.createAnalyser(); this.meter.fftSize = 1024;
    this.xf.connect(this.meter);
    this.meterData = new Float32Array(1024);
    // echo, taken before the transition fader: the tail goes on when the deck is silenced
    this.echoSend = gain(); this.echoSend.gain.value = 0;
    this.delay = ctx.createDelay(4); this.delay.delayTime.value = 0.375;
    this.echoFilter = biquad('highpass', 300);
    this.feedback = gain(); this.feedback.gain.value = 0.55;
    this.echoOut = gain(); this.echoOut.gain.value = 0.85;
    this.pre.connect(this.echoSend).connect(this.delay).connect(this.echoFilter);
    this.echoFilter.connect(this.feedback).connect(this.delay);
    this.echoFilter.connect(this.echoOut).connect(bus);
    this.verbSend = gain(); this.verbSend.gain.value = 0;
    this.pre.connect(this.verbSend).connect(reverb);
    this.vol.gain.value = Math.pow(this.knob.vol, 1.6);
  }
  duration() { return this.buffer ? this.buffer.duration : 0; }
  bpm() { return this.analysis ? this.analysis.bpm : 120; }
  period() { return 60 / this.bpm(); }
  position(t = ctx.currentTime) {
    if (!this.playing || t < this.t0) return this.offset;
    return Math.min(this.duration(), this.offset + (t - this.t0) * this.rate);
  }
  /** Position heard right now (the output latency taken out). */
  heard() { return this.position(ctx.currentTime - latency()); }
  toCtx(tp) { return this.t0 + (tp - this.offset) / this.rate; }
  /** First beat at or after song time `t`, on a grid of `step` beats (4 = bars). */
  nextBeat(t, step = 1) {
    if (!this.analysis) return t;
    const P = this.period() * step, b0 = this.analysis.bar0;
    return b0 + Math.ceil((t - b0) / P - 1e-6) * P;
  }
  /** Where an incoming song starts: its first bar, or the first bar of its strong part. */
  entryPoint(strong) {
    const a = this.analysis;
    if (!a) return 0;
    const target = strong && a.introEnd > 2 && a.introEnd < a.duration * 0.45
      ? a.introEnd - 0.05 : Math.max(0, a.firstSound - 0.05);
    let t = this.nextBeat(Math.max(0, target), 4);
    if (t < 0) t += this.period() * 4;
    return t > a.duration - 10 ? 0 : t;
  }
  install(track, buffer) {
    this.stop();
    this.track = track; this.buffer = buffer; this.analysis = track.analysis; this.offset = 0; this.rate = 1;
    this.trim = trimOf(track.analysis);
    this.input.gain.setTargetAtTime(this.trim, ctx.currentTime, 0.02);
    this.zoom = computeZoom(buffer);
    this.overview = null;
  }
  play(when = ctx.currentTime + 0.02, from = this.position()) {
    if (!this.buffer) return;
    this.cut(when);
    from = clamp(from, 0, this.duration() - 0.01);
    const s = ctx.createBufferSource();
    s.buffer = this.buffer; s.playbackRate.value = this.rate;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, when); g.gain.linearRampToValueAtTime(1, when + 0.008);
    s.connect(g).connect(this.input);
    s.start(when, from);
    this.src = s; this.srcGain = g; this.t0 = when; this.offset = from; this.playing = true;
    s.onended = () => {
      if (this.src !== s) return;
      this.offset = this.duration(); this.playing = false; this.src = null;
      endOfSong(this);
    };
  }
  /** Fade the current source out at `when` and stop it (no click). */
  cut(when = ctx.currentTime) {
    if (!this.src) return;
    const s = this.src, g = this.srcGain;
    this.src = null;
    try { g.gain.setTargetAtTime(0, when, 0.003); s.stop(when + 0.03); } catch (e) { /* already stopped */ }
  }
  stop() {
    if (this.playing) this.offset = this.position();
    this.cut(ctx.currentTime);
    this.playing = false;
    clearInterval(this.glide); this.glide = null;
  }
  seek(t) {
    if (this.playing) this.play(ctx.currentTime + 0.02, t);
    else this.offset = clamp(t, 0, this.duration());
  }
  setRate(r, when = ctx.currentTime) {
    if (this.playing) { this.offset = this.position(when); this.t0 = when; }
    this.rate = r;
    if (this.src) this.src.playbackRate.setValueAtTime(r, when);
  }
  /** Slowly bring the tempo back to `target` (after a synced transition). */
  glideTo(target, sec) {
    clearInterval(this.glide);
    const r0 = this.rate, n = Math.max(1, Math.round(sec * 4));
    let i = 0;
    this.glide = setInterval(() => {
      if (!this.playing || this.auto) { clearInterval(this.glide); this.glide = null; return; }
      i++;
      this.setRate(r0 + (target - r0) * i / n);
      if (i >= n) { clearInterval(this.glide); this.glide = null; }
    }, 250);
  }
  /** Put every parameter that transitions drive back on the knob values. */
  anchor(t = ctx.currentTime) {
    const k = this.knob, f = filterFreqs(k.filter);
    for (const [p, v] of [[this.trans.gain, 1], [this.low.gain, dB(k.low)], [this.mid.gain, dB(k.mid)],
      [this.high.gain, dB(k.high)], [this.lp.frequency, f.lp], [this.hp.frequency, f.hp],
      [this.echoSend.gain, 0], [this.verbSend.gain, 0]]) {
      p.cancelScheduledValues(t);
      p.setValueAtTime(v, t);
    }
  }
  applyKnobs() {
    if (this.auto) return;
    const k = this.knob, f = filterFreqs(k.filter), t = ctx.currentTime;
    this.low.gain.setTargetAtTime(dB(k.low), t, 0.015);
    this.mid.gain.setTargetAtTime(dB(k.mid), t, 0.015);
    this.high.gain.setTargetAtTime(dB(k.high), t, 0.015);
    this.lp.frequency.setTargetAtTime(f.lp, t, 0.015);
    this.hp.frequency.setTargetAtTime(f.hp, t, 0.015);
  }
  sync() {
    const o = other(this);
    if (!this.analysis || !o.analysis || !o.buffer) return toast(t('toast.need_analysis'));
    const r = syncRatio(this, o);
    if (Math.abs(r - 1) > 0.1) return toast(t('toast.too_far', { a: Math.round(this.bpm()), b: Math.round(o.bpm() * o.rate) }));
    this.setRate(r);
    if (this.playing && o.playing) this.alignTo(o);
    toast(t('toast.synced', { deck: this.key, bpm: (o.bpm() * o.rate).toFixed(1) }));
  }
  /** Shift this deck so that its beats land on the beats of `ref`. */
  alignTo(ref) {
    const now = ctx.currentTime + 0.06;
    const P = Math.min(ref.period() / ref.rate, this.period() / this.rate);
    const bRef = ref.toCtx(ref.nextBeat(ref.position(now)));
    const bMe = this.toCtx(this.nextBeat(this.position(now)));
    let d = (bMe - bRef) % P;
    if (d > P / 2) d -= P;
    if (d < -P / 2) d += P;
    this.play(now, this.position(now) + d * this.rate);
  }
}

/** Waveform for the zoomed view: 100 columns per second, amplitude + share of bass. */
function computeZoom(buf) {
  const sr = buf.sampleRate, L = buf.getChannelData(0), R = buf.numberOfChannels > 1 ? buf.getChannelData(1) : L;
  const step = Math.floor(sr / 100), nb = Math.ceil(buf.length / step);
  const amp = new Float32Array(nb), bass = new Float32Array(nb);
  const a = Math.exp(-2 * Math.PI * 160 / sr);
  let y = 0, max = 1e-6;
  for (let b = 0; b < nb; b++) {
    let m = 0, et = 1e-12, eb = 0;
    const end = Math.min(buf.length, (b + 1) * step);
    for (let i = b * step; i < end; i++) {
      const v = (L[i] + R[i]) * 0.5;
      y = (1 - a) * v + a * y;
      const av = v < 0 ? -v : v;
      if (av > m) m = av;
      et += v * v; eb += y * y;
    }
    amp[b] = m; bass[b] = Math.min(1, eb / et * 1.8);
    if (m > max) max = m;
  }
  for (let b = 0; b < nb; b++) amp[b] /= max;
  return { amp, bass };
}

const A = new Deck('a'), B = new Deck('b');
const DECKS = [A, B];
const other = d => d === A ? B : A;
let master = null;      // the deck that leads: the one heard, whose end triggers the next transition

/** Playback rate that brings `inc` to the tempo of `out` (half or double time allowed). */
function syncRatio(inc, out) {
  const target = out.bpm() * out.rate;
  let best = 1, gap = Infinity;
  for (const m of [1, 2, 0.5]) {
    const r = target / (inc.bpm() * m);
    if (Math.abs(r - 1) < gap) { gap = Math.abs(r - 1); best = r; }
  }
  return best;
}
function tempoGap(a, b) {
  return Math.min(...[1, 2, 0.5].map(m => Math.abs(a / (b * m) - 1)));
}

// =================================================================== saved transitions
const pS = (p, v, t) => p.setValueAtTime(v, t);
const pL = (p, v, t) => p.linearRampToValueAtTime(v, t);
const pE = (p, v, t) => p.exponentialRampToValueAtTime(Math.max(1e-4, v), t);
function powerCurve(up, n = 64) {
  const c = new Float32Array(n);
  for (let i = 0; i < n; i++) { const x = i / (n - 1); c[i] = up ? Math.sin(x * Math.PI / 2) : Math.cos(x * Math.PI / 2); }
  return c;
}
const visualEvents = [];   // visual effects timed on the audio clock
function impact(t) {
  const o = ctx.createOscillator(), g = ctx.createGain();
  o.type = 'sine';
  pS(o.frequency, 120, t); pE(o.frequency, 38, t + 0.5);
  pS(g.gain, 0.0001, t); pL(g.gain, 0.6, t + 0.01); pE(g.gain, 0.001, t + 0.9);
  o.connect(g).connect(bus);
  o.start(t); o.stop(t + 1);
}

/* Each transition: default length in beats, whether the incoming song is tempo-synced, when it comes in
   (0 = at the start, 0.5 = halfway, 1 = at the end), whether it comes in on its strong part, the curves
   drawn on its card (o = outgoing volume, i = incoming, x = effect), and the automation itself. */
const TRANSITIONS = [
  { id: 'bass_swap', beats: 32, sync: true, entry: 0,
    c: { o: [[0, 1], [.75, 1], [1, 0]], i: [[0, 0], [.25, 1], [1, 1]], x: [[.5, 0], [.5, 1]] },
    run({ out, inc, t0, D, T, from }) {
      const m = t0 + D / 2;
      pS(inc.trans.gain, 0, t0); pL(inc.trans.gain, 1, t0 + D * 0.25);
      pS(inc.low.gain, -26, t0); pS(inc.low.gain, -26, m - T * 0.25); pL(inc.low.gain, dB(inc.knob.low), m);
      pS(out.low.gain, dB(out.knob.low), m - T * 0.25); pL(out.low.gain, -26, m);
      pS(out.high.gain, dB(out.knob.high), t0 + D * 0.6); pL(out.high.gain, -8, t0 + D);
      pS(out.trans.gain, 1, t0 + D * 0.75); pL(out.trans.gain, 0, t0 + D);
      inc.play(t0, from);
    } },
  { id: 'crossfade', beats: 16, sync: true, entry: 0,
    c: { o: [[0, 1], [.3, .9], [.6, .6], [1, 0]], i: [[0, 0], [.4, .6], [.7, .9], [1, 1]] },
    run({ out, inc, t0, D, from }) {
      inc.trans.gain.setValueCurveAtTime(powerCurve(true), t0, D);
      out.trans.gain.setValueCurveAtTime(powerCurve(false), t0, D);
      inc.play(t0, from);
    } },
  { id: 'filter', beats: 16, sync: true, entry: 0,
    c: { o: [[0, 1], [.6, 1], [1, 0]], i: [[0, 0], [.3, .7], [1, 1]], x: [[0, .1], [.5, .3], [1, .95]] },
    run({ out, inc, t0, D, from }) {
      pS(inc.lp.frequency, 260, t0); pE(inc.lp.frequency, filterFreqs(inc.knob.filter).lp, t0 + D);
      pS(inc.trans.gain, 0, t0); pL(inc.trans.gain, 1, t0 + D * 0.3);
      pS(out.hp.frequency, 10, t0); pE(out.hp.frequency, 1800, t0 + D * 0.92);
      pS(out.trans.gain, 1, t0 + D * 0.6); pL(out.trans.gain, 0, t0 + D);
      inc.play(t0, from);
    } },
  { id: 'long_blend', beats: 64, sync: true, entry: 0,
    c: { o: [[0, 1], [.7, .95], [1, 0]], i: [[0, 0], [.25, .8], [.5, 1], [1, 1]], x: [[.5, 0], [.5, 1]] },
    run({ out, inc, t0, D, T, from }) {
      const m = t0 + D / 2;
      pS(inc.trans.gain, 0, t0); pL(inc.trans.gain, 0.8, t0 + D * 0.25); pL(inc.trans.gain, 1, m);
      pS(inc.low.gain, -26, t0); pS(inc.low.gain, -26, m - T * 0.5); pL(inc.low.gain, dB(inc.knob.low), m);
      pS(inc.high.gain, -6, t0); pL(inc.high.gain, dB(inc.knob.high), m);
      pS(out.mid.gain, dB(out.knob.mid), t0 + D * 0.25); pL(out.mid.gain, -7, m);
      pS(out.low.gain, dB(out.knob.low), m - T * 0.5); pL(out.low.gain, -26, m);
      pS(out.high.gain, dB(out.knob.high), t0 + D * 0.6); pL(out.high.gain, -10, t0 + D);
      pS(out.trans.gain, 1, t0 + D * 0.7); pL(out.trans.gain, 0, t0 + D);
      inc.play(t0, from);
    } },
  { id: 'reverb', beats: 8, sync: false, entry: 0.5,
    c: { o: [[0, 1], [.3, 1], [.62, 0]], i: [[.5, 0], [.9, 1], [1, 1]], x: [[0, 0], [.5, .8], [.62, .8], [1, .1]] },
    run({ out, inc, t0, D, tIn, from }) {
      pS(out.verbSend.gain, 0, t0); pL(out.verbSend.gain, 1.1, tIn);
      pS(out.verbSend.gain, 1.1, t0 + D * 0.62); pL(out.verbSend.gain, 0, t0 + D * 0.64);
      pS(out.hp.frequency, 10, t0); pE(out.hp.frequency, 500, t0 + D * 0.6);
      pS(out.trans.gain, 1, t0 + D * 0.3); pL(out.trans.gain, 0, t0 + D * 0.62);
      pS(inc.trans.gain, 0, tIn); pL(inc.trans.gain, 1, t0 + D * 0.9);
      inc.play(tIn, from);
    } },
  { id: 'echo', beats: 8, sync: false, entry: 0.5,
    c: { o: [[0, 1], [.5, 1], [.5, .55], [.62, .35], [.75, .18], [.9, .06]], i: [[.5, 0], [.5, 1], [1, 1]] },
    run({ out, inc, t0, T, tIn, from }) {
      out.delay.delayTime.value = Math.min(3.9, T * 0.75);
      pS(out.echoSend.gain, 0, t0); pL(out.echoSend.gain, 0.9, tIn - 0.01); pS(out.echoSend.gain, 0, tIn);
      pS(out.hp.frequency, 10, t0); pE(out.hp.frequency, 700, tIn);
      pS(out.trans.gain, 1, tIn - 0.015); pL(out.trans.gain, 0, tIn);
      pS(inc.trans.gain, 1, tIn);
      inc.play(tIn, from);
    } },
  { id: 'riser', beats: 16, sync: false, entry: 1, strong: true,
    c: { o: [[0, 1], [1, .8], [1, 0]], i: [[1, 0], [1, 1]], x: [[0, 0], [.5, .25], [1, .95]] },
    run({ out, inc, t0, tIn, from }) {
      const n = ctx.createBufferSource(); n.buffer = noise; n.loop = true;
      const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.Q.value = 3;
      const g = ctx.createGain(); g.gain.value = 0;
      n.connect(bp).connect(g).connect(bus);
      pS(bp.frequency, 350, t0); pE(bp.frequency, 9000, tIn);
      pS(g.gain, 0.0001, t0); pE(g.gain, 0.25, tIn - 0.02); pL(g.gain, 0, tIn + 0.03);
      n.start(t0); n.stop(tIn + 0.1);
      pS(out.hp.frequency, 10, t0); pE(out.hp.frequency, 2400, tIn);
      pS(out.low.gain, dB(out.knob.low), t0); pL(out.low.gain, -26, tIn);
      pS(out.trans.gain, 1, tIn - 0.02); pL(out.trans.gain, 0, tIn);
      impact(tIn);
      pS(inc.trans.gain, 1, tIn);
      inc.play(tIn, from);
      visualEvents.push({ t: tIn });
    } },
  { id: 'cut', beats: 4, sync: false, entry: 1, strong: true,
    c: { o: [[0, 1], [1, 1], [1, 0]], i: [[1, 0], [1, 1]] },
    run({ out, inc, T, tIn, from }) {
      out.delay.delayTime.value = Math.min(3.9, T * 0.5);
      pS(out.echoSend.gain, 0, tIn - T); pL(out.echoSend.gain, 0.8, tIn - 0.01); pS(out.echoSend.gain, 0, tIn);
      pS(out.trans.gain, 1, tIn - 0.01); pL(out.trans.gain, 0, tIn);
      pS(inc.trans.gain, 1, tIn);
      inc.play(tIn, from);
      visualEvents.push({ t: tIn });
    } },
  { id: 'brake', beats: 4, sync: false, entry: 1, strong: true,
    c: { o: [[0, 1], [.5, 1], [.75, .7], [.92, .3], [1, 0]], i: [[1, 0], [1, 1]] },
    run({ out, inc, T, tIn, from }) {
      const tb = tIn - Math.min(2 * T, 1.6);
      if (out.src) { pS(out.src.playbackRate, out.rate, tb); pE(out.src.playbackRate, 0.06, tIn); }
      pS(out.lp.frequency, filterFreqs(out.knob.filter).lp, tb); pE(out.lp.frequency, 280, tIn);
      pS(out.trans.gain, 1, tIn - 0.06); pL(out.trans.gain, 0, tIn);
      pS(inc.trans.gain, 1, tIn);
      inc.play(tIn, from);
      visualEvents.push({ t: tIn });
    } },
  { id: 'spinback', beats: 4, sync: false, entry: 1, strong: true,
    c: { o: [[0, 1], [.5, 1], [.5, .9], [1, 0]], i: [[1, 0], [1, 1]], x: [[.5, .9], [.75, .3], [1, .05]] },
    run({ out, inc, T, tIn, from }) {
      const tr = tIn - Math.min(2 * T, 1.4);
      const pos = out.position(tr), sr = out.buffer.sampleRate;
      const start = Math.max(0, pos - 8), len = Math.max(1, Math.floor((pos - start) * sr)), i0 = Math.floor(start * sr);
      const rb = ctx.createBuffer(out.buffer.numberOfChannels, len, sr);
      for (let c = 0; c < rb.numberOfChannels; c++) {
        const s = out.buffer.getChannelData(c), d = rb.getChannelData(c);
        for (let i = 0; i < len; i++) d[i] = s[i0 + len - 1 - i] || 0;
      }
      const s = ctx.createBufferSource(); s.buffer = rb;
      const g = ctx.createGain();
      s.connect(g).connect(out.input);
      pS(s.playbackRate, 2.8 * out.rate, tr); pE(s.playbackRate, 0.3, tIn);
      pS(g.gain, 1, tr); pL(g.gain, 0, tIn);
      s.start(tr); s.stop(tIn + 0.05);
      out.cut(tr);
      pS(inc.trans.gain, 1, tIn);
      inc.play(tIn, from);
      visualEvents.push({ t: tIn });
    } },
];
const TRANS = Object.fromEntries(TRANSITIONS.map(x => [x.id, x]));
const transName = id => t(`transition.${id}.name`);
const transLong = id => t(`transition.${id}.long`);

// --- the best transition for this pair of songs
const history = [];
let advice = null;
function bestTransition(out, inc) {
  const a = out && out.analysis, b = inc && inc.analysis;
  if (!a || !b) return { id: 'crossfade', beats: 16, reason: 'analysing', vars: {} };
  const ba = a.bpm * (out.rate || 1), gap = tempoGap(ba, b.bpm);
  const close = gap <= 0.03, synced = gap <= 0.08, reliable = Math.min(a.conf, b.conf) >= 0.2;
  const eO = a.outroEnergy, eI = b.introEnergy, louder = b.rms > a.rms * 1.15;
  const s = {
    bass_swap: synced && reliable ? 0.95 - gap * 4 + (eO > 0.7 && eI > 0.5 ? 0.15 : 0) : 0,
    long_blend: close && reliable ? 0.55 + (eO < 0.85 && eI < 0.85 ? 0.45 : 0) : 0,
    crossfade: 0.45 + (a.fadesOut ? 0.45 : 0) + (eO < 0.6 ? 0.2 : 0) - (synced && reliable ? 0.1 : 0),
    filter: synced ? 0.7 + (eI < 0.6 ? 0.15 : 0) - gap : 0.3,
    echo: 0.45 + (!synced ? 0.35 : 0) + (eO > 0.8 ? 0.1 : 0),
    reverb: 0.35 + (eO < 0.7 ? 0.2 : 0) + (!synced ? 0.15 : 0),
    riser: 0.3 + (louder ? 0.3 : 0) + (!synced ? 0.12 : 0) + (eI > 0.9 ? 0.1 : 0),
    cut: 0.25 + (!synced ? 0.15 : 0) + (eI > 1 ? 0.2 : 0),
    brake: gap > 0.15 ? 0.62 : 0.2,
    spinback: 0.22 + (gap > 0.12 ? 0.25 : 0),
  };
  history.forEach((h, i) => { if (s[h] !== undefined) s[h] -= i === 0 ? 0.25 : 0.08; });   // some variety
  const id = Object.keys(s).reduce((x, y) => s[y] > s[x] ? y : x);
  const beats = { bass_swap: close ? 32 : 16, long_blend: 64, crossfade: a.fadesOut ? 8 : 16 }[id] || TRANS[id].beats;
  const reason = { crossfade: a.fadesOut ? 'crossfade_fading' : 'crossfade', echo: synced ? 'echo_strong' : 'echo_far' }[id] || id;
  return { id, beats, reason, vars: { a: Math.round(ba), b: Math.round(b.bpm) } };
}
const reasonText = adv => t('reason.' + adv.reason, adv.vars);
function currentChoice() {
  if (cfg.best && advice) return advice;
  return { id: cfg.transition, beats: cfg.beats };
}

// --- the engine
let transition = null;
function startTransition(plan = currentChoice(), quiet = false) {
  wake();
  const say = key => { if (!quiet) toast(t(key)); return false; };
  if (transition) return say('toast.already_running');
  const out = master && master.playing ? master : (A.playing ? A : B.playing ? B : null);
  if (!out) return say('toast.start_first');
  const inc = other(out);
  if (!inc.buffer) return say('toast.nothing_next');
  if (inc.playing) return say('toast.both_playing_stop');
  const P = TRANS[plan.id] || TRANS.crossfade;
  let beats = plan.beats || P.beats;
  clearInterval(out.glide); clearInterval(inc.glide); out.glide = inc.glide = null;

  inc.rate = 1;
  if (P.sync && out.analysis && inc.analysis) {
    const r = syncRatio(inc, out);
    if (Math.abs(r - 1) <= 0.08) inc.rate = r;
  }
  const now = ctx.currentTime;
  const outEnd = out.analysis ? Math.min(out.analysis.lastSound + 1, out.duration()) : out.duration();
  let bar;
  for (;;) {   // next bar of the outgoing song; shorter when the song ends too soon
    bar = out.nextBeat(out.position(now + 0.15), 4);
    if (bar + beats * out.period() <= outEnd || beats <= 2) break;
    beats /= 2;
  }
  const t0 = bar >= out.duration() - 0.05 ? now + 0.12 : Math.max(now + 0.05, out.toCtx(bar));
  const T = out.period() / out.rate, D = beats * T, tIn = t0 + (P.entry || 0) * D;
  const from = inc.entryPoint(P.strong);

  out.anchor(now); inc.anchor(now);
  out.auto = inc.auto = true;
  inc.xf.gain.cancelScheduledValues(now); inc.xf.gain.setValueAtTime(1, now);
  try {
    P.run({ out, inc, t0, D, T, tIn, from });
  } catch (e) {
    console.error(e);
    out.anchor(); inc.anchor(); out.auto = inc.auto = false;
    if (!quiet) toast(t('toast.transition_failed', { error: e.message }));
    return false;
  }
  transition = { P, out, inc, t0, D, tIn, end: t0 + D, x0: xfPos, x1: inc === A ? 0 : 1, beats };
  history.unshift(P.id); history.length = Math.min(history.length, 4);
  transition.timer = setTimeout(finishTransition, Math.max(0, (t0 + D - ctx.currentTime) * 1000 + 60));
  const st = $('#stage-trans');
  st.textContent = transLong(P.id); st.classList.add('on');
  setTimeout(() => st.classList.remove('on'), Math.min(2600, D * 1000));
  updateCards(); updateDecks();
  return true;
}
function finishTransition() {
  const tr = transition;
  if (!tr) return;
  if (ctx.currentTime < tr.end - 0.01) { tr.timer = setTimeout(finishTransition, 50); return; }
  const { out, inc } = tr;
  out.stop(); out.rate = 1; out.auto = false; out.anchor();
  inc.auto = false; inc.anchor();
  out.manual = false; inc.manual = false;
  master = inc;
  transition = null;
  xfPos = tr.x1; applyXf();
  if (Math.abs(inc.rate - 1) > 0.002) inc.glideTo(1, 45);
  updateCards(); updateDecks(); updateAdvice(); renderList();
  setTimeout(prepareNext, 400);
}
function endOfSong(deck) {
  if (transition && (transition.out === deck || transition.inc === deck)) return;
  if (master === deck) {
    const o = other(deck);
    if (autoMix && o.buffer && !o.playing) {
      o.play(); master = o; xfTo(o === A ? 0 : 1); setTimeout(prepareNext, 400);
    }
  }
  updateDecks();
}

// auto mix: starts the transition at the right place near the end
let autoMix = false;
function exitPoint(out, plan) {
  const a = out.analysis;
  if (!a) return out.duration() - 14;
  const P = TRANS[plan.id] || TRANS.crossfade;
  const Dt = (plan.beats || P.beats) * out.period();
  let s = Math.min(a.outroStart, a.lastSound - Dt);
  if (s < a.duration * 0.45) s = a.lastSound - Dt - 4;
  const Pb = out.period() * 4;
  s = a.bar0 + Math.floor((s - a.bar0) / Pb) * Pb;
  return Math.max(0, s);
}
setInterval(() => {
  if (!autoMix || transition) return;
  const out = master;
  if (!out || !out.playing) return;
  const inc = other(out);
  if (!inc.buffer || inc.playing || inc.loading) { prepareNext(); return; }
  const plan = currentChoice();
  if (out.position() >= exitPoint(out, plan) - 0.6 * out.rate) startTransition(plan, true);
}, 80);

// =================================================================== library
const tracks = new Map();
let order = [];
let settingsTimer = null;
function saveSettings() {
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(() => api('settings', { settings: { ...cfg, ui_language: uiLang } }), 400);
}
const ready = p => p && !p.missing && (!p.conversion || p.conversion === 'done');
function nextAfter(id) {
  const i = order.indexOf(id);
  for (let k = i + 1; k < order.length; k++) {
    const p = tracks.get(order[k]);
    if (ready(p)) return p.id;
  }
  return null;
}

// --- decoding + analysis
const soundCache = new Map();
async function decode(p) {
  if (soundCache.has(p.id)) { const b = soundCache.get(p.id); soundCache.delete(p.id); soundCache.set(p.id, b); return b; }
  let bytes;
  if (p.file) bytes = await p.file.arrayBuffer();
  else {
    const r = await fetch(`/track/${p.id}?t=${TOKEN}`);
    if (!r.ok) throw new Error('file not found');
    bytes = await r.arrayBuffer();
  }
  const buf = await ctx.decodeAudioData(bytes);
  soundCache.set(p.id, buf);
  while (soundCache.size > 2) soundCache.delete(soundCache.keys().next().value);
  return buf;
}
const worker = new Worker('/analysis.js');
const waiting = new Map();
worker.onmessage = e => { const r = waiting.get(e.data.id); waiting.delete(e.data.id); if (r) r(e.data); };
function analyseBuffer(id, buf) {
  const f = Math.max(1, Math.round(buf.sampleRate / 11025)), sr = buf.sampleRate / f, n = Math.floor(buf.length / f);
  const L = buf.getChannelData(0), R = buf.numberOfChannels > 1 ? buf.getChannelData(1) : L;
  const m = new Float32Array(n);
  for (let i = 0, k = 0; i < n; i++) {
    let s = 0;
    for (let j = 0; j < f; j++, k++) s += L[k] + R[k];
    m[i] = s / (2 * f);
  }
  return new Promise((ok, ko) => {
    waiting.set(id, r => r.error ? ko(new Error(r.error)) : ok(r.analysis));
    worker.postMessage({ id, samples: m, sr }, [m.buffer]);
  });
}
const analysisQueue = [];
let analysing = null;
function queueAnalysis(p) {
  if (!p || (p.analysis && p.analysis.v === 2) || p.unreadable || !ready(p) || analysisQueue.includes(p.id) || analysing === p.id) return;
  analysisQueue.push(p.id);
  runAnalysis();
}
async function runAnalysis() {
  if (analysing) return;
  while (analysisQueue.length) {
    const id = analysisQueue.shift(), p = tracks.get(id);
    if (!p || p.analysis) continue;
    analysing = id; updateStatus(); updateRow(id);
    try { await analyseTrack(p); }
    catch (e) { p.unreadable = true; console.warn(p.name, e); }
    analysing = null;
    updateRow(id); updateAdvice(); prepareNext();
  }
  updateStatus();
}
async function analyseTrack(p, buf) {
  if (p.analysis) return p.analysis;
  if (!p.pending) {
    p.pending = (async () => {
      const b = buf || await decode(p);
      p.analysis = await analyseBuffer(p.id, b);
      if (!p.memory) api('analysis', { id: p.id, analysis: p.analysis });
      for (const d of DECKS) if (d.track === p) {
        d.analysis = p.analysis; d.trim = trimOf(p.analysis);
        d.input.gain.setTargetAtTime(d.trim, ctx.currentTime, 0.05);
      }
      return p.analysis;
    })();
  }
  try { return await p.pending; } finally { p.pending = null; }
}

// --- load a song on a deck
async function load(deck, id, { manual = false } = {}) {
  const p = tracks.get(id);
  if (!ready(p)) return false;
  if (transition && (transition.out === deck || transition.inc === deck)) { toast(t('toast.wait_transition')); return false; }
  if (deck.playing) { toast(t('toast.deck_playing', { deck: deck.key })); return false; }
  deck.loading = id; updateDecks();
  try {
    const buf = await decode(p);
    if (deck.loading !== id) return false;
    if (!p.analysis) await analyseTrack(p, buf);
    if (deck.loading !== id || deck.playing) return false;
    deck.install(p, buf);
    deck.manual = manual;
  } catch (e) {
    console.warn(e);
    toast(t('toast.cannot_read', { name: p.name }), { error: true });
    deck.loading = null; updateDecks();
    return false;
  }
  deck.loading = null;
  if (manual && !A.playing && !B.playing) master = deck;
  if (!master) master = deck;
  loadLyrics(p.id);
  updateDecks(); renderList(); updateAdvice();
  if (deck === master) prepareNext();
  return true;
}
/** Put the next song of the playlist on the free deck, unless it was chosen by hand. */
function prepareNext() {
  if (transition || !master || !master.track) return;
  const o = other(master);
  if (o.playing || o.loading || (o.track && o.manual)) return;
  const id = nextAfter(master.track.id);
  if (!id || (o.track && o.track.id === id)) return;
  load(o, id);
}
function freeDeck() {
  if (!A.playing && !B.playing) return A.track && !B.track ? B : (master === A && A.track ? B : A);
  if (!A.playing) return A;
  if (!B.playing) return B;
  return null;
}
async function togglePlay(deck) {
  wake();
  if (!deck.buffer) {
    const id = order.find(i => ready(tracks.get(i)));
    if (!id) return toast(t('toast.import_first'));
    if (!await load(deck, id, { manual: true })) return;
  }
  if (transition && (transition.out === deck || transition.inc === deck)) return;
  if (deck.playing) {
    deck.stop();
    if (master === deck && other(deck).playing) master = other(deck);
  } else {
    if (deck.position() >= deck.duration() - 0.05) deck.offset = 0;
    deck.play();
    if (!other(deck).playing) { master = deck; xfTo(deck === A ? 0 : 1); }
    setTimeout(prepareNext, 300);
  }
  updateDecks(); updateAdvice();
}

// --- playlist
function stateHtml(p) {
  let h = '';
  for (const d of DECKS) if (d.track && d.track.id === p.id) h += `<span class="badge">${d.key}</span>`;
  if (p.missing) return h + `<span class="bad">${esc(t('state.missing'))}</span>`;
  if (p.conversion === 'queued' || p.conversion === 'running') return h + esc(t('state.converting'));
  if (p.conversion === 'error') return h + `<span class="bad" title="${esc(p.error || '')}">${esc(t('state.conversion_failed'))}</span>`;
  if (analysing === p.id || analysisQueue.includes(p.id)) return h + esc(t('state.analysing'));
  if (p.unreadable) return h + `<span class="bad">${esc(t('state.unreadable'))}</span>`;
  if (master && master.track && nextAfter(master.track.id) === p.id && !h) h += esc(t('state.next')) + ' · ';
  if (p.memory) return h + esc(t('state.no_lyrics'));
  switch (p.lyrics) {
    case 'done': return h + `<span class="ok">♪ ${esc(t('state.lyrics_done'))}</span>`;
    case 'running': return h + esc(t('state.lyrics_running', { pct: Math.round((p.pct || 0) * 100) }));
    case 'none': return h + esc(t('state.instrumental'));
    case 'error': return h + `<span class="bad">${esc(t('state.lyrics_error'))}</span>`;
    default: return h + (cfg.lyrics ? esc(t('state.lyrics_queued')) : '');
  }
}
function rowHtml(p, i) {
  const [title, artist] = splitName(p.name);
  const a = p.analysis;
  let energy = '';
  if (a && a.energy && a.energy.length) {
    const n = 12, e = a.energy;
    for (let k = 0; k < n; k++) {
      const i0 = Math.floor(k * e.length / n), i1 = Math.max(i0 + 1, Math.floor((k + 1) * e.length / n));
      let s = 0; for (let j = i0; j < i1; j++) s += e[j];
      energy += `<i style="height:${Math.max(8, s / (i1 - i0) / 255 * 100)}%"></i>`;
    }
  }
  const on = DECKS.filter(d => d.track && d.track.id === p.id).map(d => ' on-' + d.key).join('');
  return `<li data-id="${p.id}" draggable="true" class="${p.missing ? 'missing' : ''}${on}" title="${esc(t('list.row.title'))}">
    <span class="n">${String(i + 1).padStart(2, '0')}</span>
    <span class="t"><b>${esc(title)}</b><small>${esc(artist || (p.source ? t('deck.converted') : ''))}</small></span>
    <span class="c">${a ? a.bpm.toFixed(0) : '…'}</span>
    <span class="c">${a ? clock(a.duration) : ''}</span>
    <span class="nrj">${energy}</span>
    <span class="state">${stateHtml(p)}</span>
    <span class="act"><button data-a="a" title="${esc(t('list.load', { deck: 'a' }))}">a</button><button data-a="b" title="${esc(t('list.load', { deck: 'b' }))}">b</button><button data-a="lyrics" title="${esc(t('list.show_lyrics'))}">♪</button><button data-a="x" title="${esc(t('list.remove'))}">✕</button></span>
  </li>`;
}
function renderList() {
  const q = fold($('#search').value.trim());
  const ids = order.filter(id => tracks.has(id) && (!q || fold(tracks.get(id).name).includes(q)));
  $('#list').innerHTML = ids.length
    ? ids.map(id => rowHtml(tracks.get(id), order.indexOf(id))).join('')
    : `<li class="empty">${esc(tracks.size ? t('list.none_match') : t('list.empty'))}</li>`;
  $('#meta-counts').innerHTML = tHtml('meta.counts', { n: tracks.size, k: TRANSITIONS.length });
  $('#welcome').hidden = tracks.size > 0;
}
function updateRow(id) {
  const li = $(`#list li[data-id="${id}"]`), p = tracks.get(id);
  if (!li || !p) return;
  const e = li.querySelector('.state'), h = stateHtml(p);
  if (e.innerHTML !== h) e.innerHTML = h;
  if (p.analysis && li.querySelector('.c').textContent === '…') li.outerHTML = rowHtml(p, order.indexOf(id));
}
function updateStatus() {
  const all = [...tracks.values()];
  const conv = all.filter(p => p.conversion === 'queued' || p.conversion === 'running').length;
  const ana = analysisQueue.length + (analysing ? 1 : 0);
  const running = all.find(p => p.lyrics === 'running');
  const queued = all.filter(p => !p.memory && ready(p) && (p.lyrics === 'queued' || p.lyrics == null)).length;
  const parts = [];
  if (conv) parts.push(t('status.converting', { n: conv }));
  if (ana) parts.push(t('status.analysing', { n: ana }));
  if (cfg.lyrics && running) parts.push(t('status.lyrics', { pct: Math.round((running.pct || 0) * 100) }) + (queued ? ' · ' + t('status.queued', { n: queued }) : ''));
  else if (cfg.lyrics && queued) parts.push(t('status.lyrics_queued', { n: queued }));
  $('#status').textContent = parts.join(' · ') || t('status.ready');
}
let lastDrop = 0;
function receiveTracks(list) {
  lastDrop = 0;
  let added = 0;
  for (const p of list || []) {
    const old = tracks.get(p.id);
    if (!old) added++;
    tracks.set(p.id, Object.assign(old || {}, p));
    if (!order.includes(p.id)) order.push(p.id);
    queueAnalysis(tracks.get(p.id));
  }
  renderList(); updateStatus();
  if (list && list.length) {
    const n = added || list.length, videos = list.filter(p => p.source).length;
    toast(t('toast.added', { n }) + (videos ? ' ' + t('toast.added_videos', { n: videos }) : ''));
  } else if (list) toast(t('toast.nothing_found'));
  if (!A.track && !A.loading) {
    const id = order.find(i => ready(tracks.get(i)));
    if (id) load(A, id, { manual: true });
  } else prepareNext();
  pollSoon();
}
window.receiveTracks = receiveTracks;   // called by mix.py when files are dropped on the window
function filesInMemory(files) {
  const list = [];
  for (const f of files) {
    if (!/\.(mp3|wav|m4a|aac|ogg|flac|opus|mp4|webm|mov)$/i.test(f.name)) continue;
    const id = 'm' + fold(f.name + f.size).replace(/[^a-z0-9]/g, '').slice(-14);
    list.push({ id, name: f.name.replace(/\.[^.]+$/, ''), file: f, memory: true, analysis: null });
  }
  receiveTracks(list);
}
async function importFiles() {
  try {
    const r = await api('import');
    if (r.no_window) return $('#files').click();
    if (r.tracks && r.tracks.length) receiveTracks(r.tracks);
  } catch (e) { toast(t('toast.import_failed'), { error: true }); }
}
/** Sort the rest of the playlist so that each song follows one with a close tempo. */
function smoothOrder() {
  const current = master && master.track ? master.track.id : null;
  let rest = order.filter(id => id !== current && tracks.get(id).analysis);
  const without = order.filter(id => id !== current && !tracks.get(id).analysis);
  const result = current ? [current] : [];
  let ref = current ? tracks.get(current).analysis : null;
  if (!ref && rest.length) {
    rest.sort((x, y) => tracks.get(x).analysis.bpm - tracks.get(y).analysis.bpm);
    result.push(rest.shift()); ref = tracks.get(result[result.length - 1]).analysis;
  }
  while (rest.length && ref) {
    let k = 0, bd = Infinity;
    rest.forEach((id, i) => {
      const a = tracks.get(id).analysis;
      const d = tempoGap(ref.bpm, a.bpm) + (a.bpm < ref.bpm ? 0.01 : 0);
      if (d < bd) { bd = d; k = i; }
    });
    const id = rest.splice(k, 1)[0];
    result.push(id); ref = tracks.get(id).analysis;
  }
  order = [...result, ...without];
  api('order', { ids: order.filter(id => !tracks.get(id).memory) });
  renderList(); prepareNext();
  toast(t('toast.smooth_done'));
}

// --- background jobs (video conversion, lyrics)
let pollTimer = null;
function pollSoon() { clearTimeout(pollTimer); pollTimer = setTimeout(poll, 600); }
async function poll() {
  clearTimeout(pollTimer);
  try {
    const states = await api('jobs');
    for (const [id, e] of Object.entries(states)) {
      const p = tracks.get(id);
      if (!p) continue;
      if (e.conversion !== undefined && e.conversion !== p.conversion) {
        p.conversion = e.conversion;
        if (e.conversion === 'done') { queueAnalysis(p); prepareNext(); }
        if (e.conversion === 'error') toast(t('toast.conversion_failed', { name: p.name }), { error: true });
      }
      if (e.lyrics !== undefined && e.lyrics !== p.lyrics) {
        p.lyrics = e.lyrics;
        if (e.lyrics === 'done') {
          lyricsCache.delete(id);
          loadLyrics(id);
          toast(t('toast.lyrics_ready', { name: splitName(p.name)[0] }));
        }
        if (id === lyricsId) renderLyrics();
      }
      p.pct = e.pct; p.error = e.error;
      updateRow(id);
    }
    if (lyricsId && tracks.get(lyricsId) && tracks.get(lyricsId).lyrics === 'running') updateGauge();
    updateStatus();
  } catch (e) { /* server busy: try again later */ }
  const busy = [...tracks.values()].some(p => !p.memory && (p.conversion === 'queued' || p.conversion === 'running'
    || (cfg.lyrics && ready(p) && (p.lyrics === 'queued' || p.lyrics === 'running' || p.lyrics == null))));
  pollTimer = setTimeout(poll, busy ? 1500 : 8000);
}

// =================================================================== lyrics
const lyricsCache = new Map();
let lyricsId = null, lyricsFollow = true, activeLine = -1;
async function loadLyrics(id) {
  const p = tracks.get(id);
  if (!p || p.memory || p.lyrics !== 'done') return null;
  if (lyricsCache.has(id)) return lyricsCache.get(id);
  const promise = api('lyrics', { id }).then(d => { lyricsCache.set(id, d); if (id === lyricsId) renderLyrics(); return d; })
    .catch(() => { lyricsCache.delete(id); return null; });
  lyricsCache.set(id, promise);
  return promise;
}
const lyricsOf = id => { const d = lyricsCache.get(id); return d && !(d instanceof Promise) ? d : null; };
function showLyrics(id, follow) {
  lyricsFollow = follow;
  if (id === lyricsId) { renderLyrics(); return; }
  lyricsId = id; activeLine = -1;
  if (id) loadLyrics(id);
  renderLyrics();
}
const wordsOf = l => l.words && l.words.length ? l.words : [{ s: l.s, e: l.e, w: l.text }];
function renderLyrics() {
  const box = $('#lyrics-text'), p = tracks.get(lyricsId);
  $('#follow').hidden = lyricsFollow;
  $('#open-lyrics').hidden = !(p && p.lyrics === 'done');
  $('#redo').hidden = !(p && !p.memory && ['done', 'none', 'error'].includes(p.lyrics));
  activeLine = -1;
  const info = h => { box.innerHTML = `<p class="info">${h}</p>`; };
  if (!p) { $('#lyrics-of').textContent = '—'; return info(esc(t('lyrics.intro'))); }
  const [title, artist] = splitName(p.name);
  $('#lyrics-of').textContent = title + (artist ? ' · ' + artist : '');
  if (p.memory) return info(esc(t('lyrics.memory')));
  if (p.conversion === 'queued' || p.conversion === 'running') return info(esc(t('lyrics.converting')));
  if (p.conversion === 'error') return info(esc(t('lyrics.conversion_failed')));
  switch (p.lyrics) {
    case 'running':
      box.innerHTML = `<p class="info">${esc(t('lyrics.running'))} <b id="lyrics-pct">${Math.round((p.pct || 0) * 100)} %</b></p><div class="gauge"><i id="lyrics-gauge" style="width:${(p.pct || 0) * 100}%"></i></div><p class="info">${esc(t('lyrics.running_sub'))}</p>`;
      return;
    case 'none': return info(esc(t('lyrics.none')));
    case 'error': return info(esc(p.error ? t('lyrics.error_detail', { error: p.error }) : t('lyrics.error')));
    case 'done': break;
    default: return info(esc(cfg.lyrics ? t('lyrics.queued') : t('lyrics.off')));
  }
  const d = lyricsOf(p.id);
  if (!d) return info(esc(t('lyrics.loading')));
  if (!d.lines || !d.lines.length) return info(esc(t('lyrics.none')));
  box.innerHTML = d.lines.map((l, i) =>
    `<p data-i="${i}" data-s="${l.s}">${wordsOf(l).map(w => `<span data-s="${w.s}" data-e="${w.e}">${esc(w.w)}</span>`).join('')}</p>`
  ).join('') + `<p class="info" style="margin-top:14px">${tHtml('lyrics.footer', { language: d.language ? languageName(d.language) : '?' })}</p>`;
}
function updateGauge() {
  const p = tracks.get(lyricsId), g = $('#lyrics-gauge'), n = $('#lyrics-pct');
  if (!p || !g) return;
  g.style.width = (p.pct || 0) * 100 + '%';
  n.textContent = Math.round((p.pct || 0) * 100) + ' %';
}
function deckOf(id) { return DECKS.find(d => d.track && d.track.id === id) || null; }
function lineAt(lines, t) {
  let i = -1;
  for (let k = 0; k < lines.length; k++) { if (lines[k].s <= t + 0.15) i = k; else break; }
  return i;
}
function karaoke() {
  if (!lyricsId) return;
  const d = lyricsOf(lyricsId), deck = deckOf(lyricsId);
  if (!d || !d.lines || !d.lines.length || !deck) return;
  const now = deck.heard(), i = lineAt(d.lines, now), box = $('#lyrics-text');
  if (i !== activeLine) {
    box.querySelectorAll('p.active').forEach(p => { p.classList.remove('active'); p.querySelectorAll('span').forEach(s => s.className = ''); });
    activeLine = i;
    const p = box.querySelector(`p[data-i="${i}"]`);
    if (p) { p.classList.add('active'); box.scrollTo({ top: p.offsetTop - box.clientHeight * 0.32, behavior: 'smooth' }); }
  }
  const p = box.querySelector(`p[data-i="${i}"]`);
  if (p) p.querySelectorAll('span').forEach(s => {
    const c = now >= +s.dataset.s ? (now < +s.dataset.e ? 'said now' : 'said') : '';
    if (s.className !== c) s.className = c;
  });
}
// lyrics on the stage: those of the song heard the most
let stageLine = -2, stageId = null;
function stageLyrics(deck) {
  const line = $('#sl-line'), next = $('#sl-next');
  const d = deck && deck.track ? lyricsOf(deck.track.id) : null;
  if (!cfg.stage_lyrics || !d || !d.lines || !d.lines.length || !deck.playing) {
    if (stageLine !== -2) { line.innerHTML = ''; next.textContent = ''; stageLine = -2; }
    return;
  }
  const now = deck.heard(), L = d.lines;
  let i = lineAt(L, now);
  if (i >= 0 && now > L[i].e + 2.5 && (!L[i + 1] || L[i + 1].s - now > 1.2)) i = -1;   // a gap: clear
  if (i !== stageLine || stageId !== deck.track.id) {
    stageLine = i; stageId = deck.track.id;
    if (i < 0) { line.innerHTML = ''; next.textContent = ''; }
    else {
      line.innerHTML = wordsOf(L[i]).map(w => `<span data-s="${w.s}" data-e="${w.e}">${esc(w.w)}</span>`).join('');
      next.textContent = L[i + 1] ? L[i + 1].text : '';
    }
  }
  if (i >= 0) line.querySelectorAll('span').forEach(s => {
    const c = now >= +s.dataset.s ? (now < +s.dataset.e ? 'said now' : 'said') : '';
    if (s.className !== c) s.className = c;
  });
}

// =================================================================== controls (knobs, sliders)
function arc(r, a1, a2) {
  const p = d => [Math.sin(d * Math.PI / 180) * r, -Math.cos(d * Math.PI / 180) * r];
  const [x1, y1] = p(a1), [x2, y2] = p(a2);
  return `M${x1.toFixed(2)} ${y1.toFixed(2)}A${r} ${r} 0 ${a2 - a1 > 180 ? 1 : 0} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
}
class Knob {
  constructor(parent, { label, value = 0, reset = 0, min = -1, max = 1, change }) {
    Object.assign(this, { min, max, reset, change, label });
    const el = this.el = document.createElement('div');
    el.className = 'knob'; el.tabIndex = 0;
    el.setAttribute('role', 'slider');
    el.innerHTML = `<svg viewBox="-20 -20 40 40"><path class="track" d="${arc(16, -135, 135)}"/><path class="arc"/><circle class="cap" r="11"/><line class="needle" x1="0" y1="-4" x2="0" y2="-10"/></svg><span></span>`;
    this.arcEl = el.querySelector('.arc'); this.needle = el.querySelector('.needle'); this.text = el.querySelector('span');
    parent.appendChild(el);
    let y0 = 0, v0 = 0;
    el.addEventListener('pointerdown', e => { el.setPointerCapture(e.pointerId); y0 = e.clientY; v0 = this.v; e.preventDefault(); el.focus(); });
    el.addEventListener('pointermove', e => { if (el.hasPointerCapture(e.pointerId)) this.set(v0 - (e.clientY - y0) * (max - min) / 170); });
    el.addEventListener('dblclick', () => this.set(reset));
    el.addEventListener('wheel', e => { e.preventDefault(); this.set(this.v - Math.sign(e.deltaY) * (max - min) / 40); }, { passive: false });
    el.addEventListener('keydown', e => {
      const step = (max - min) / 40;
      if (e.key === 'ArrowUp' || e.key === 'ArrowRight') { this.set(this.v + step); e.preventDefault(); e.stopPropagation(); }
      if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') { this.set(this.v - step); e.preventDefault(); e.stopPropagation(); }
      if (e.key === 'Home' || e.key === '0') { this.set(reset); e.preventDefault(); e.stopPropagation(); }
    });
    this.translate();
    this.set(value, false);
  }
  translate() { this.text.textContent = t(this.label); this.el.setAttribute('aria-label', t(this.label)); }
  set(v, emit = true) {
    this.v = clamp(v, this.min, this.max);
    if (Math.abs(this.v - this.reset) < (this.max - this.min) * 0.012) this.v = this.reset;
    this.draw(this.v);
    this.el.setAttribute('aria-valuenow', this.v.toFixed(2));
    if (emit && this.change) this.change(this.v);
  }
  draw(v) {
    const a = -135 + (clamp(v, this.min, this.max) - this.min) / (this.max - this.min) * 270;
    const a0 = this.min < 0 ? 0 : -135;
    this.arcEl.setAttribute('d', Math.abs(a - a0) < 0.5 ? '' : arc(16, Math.min(a, a0), Math.max(a, a0)));
    this.needle.setAttribute('transform', `rotate(${a.toFixed(1)})`);
    this.el.classList.toggle('killed', v <= this.min + (this.max - this.min) * 0.03);
  }
}
class Slider {
  constructor(el, { vertical = false, value = 0.5, reset = 0.5, change }) {
    Object.assign(this, { el, vertical, reset, change });
    this.handle = el.querySelector('.handle');
    const at = e => {
      const r = el.getBoundingClientRect();
      return vertical ? 1 - (e.clientY - r.top - 4) / (r.height - 8) : (e.clientX - r.left - 6) / (r.width - 12);
    };
    el.addEventListener('pointerdown', e => { if (this.locked) return; el.setPointerCapture(e.pointerId); this.set(at(e)); e.preventDefault(); el.focus(); });
    el.addEventListener('pointermove', e => { if (el.hasPointerCapture(e.pointerId) && !this.locked) this.set(at(e)); });
    el.addEventListener('dblclick', () => { if (!this.locked) this.set(reset); });
    el.addEventListener('keydown', e => {
      if (this.locked) return;
      const up = vertical ? 'ArrowUp' : 'ArrowRight', down = vertical ? 'ArrowDown' : 'ArrowLeft';
      if (e.key === up) { this.set(this.v + 0.04); e.preventDefault(); e.stopPropagation(); }
      if (e.key === down) { this.set(this.v - 0.04); e.preventDefault(); e.stopPropagation(); }
    });
    this.set(value, false);
  }
  set(v, emit = true) {
    this.v = clamp(v, 0, 1);
    this.draw(this.v);
    this.el.setAttribute('aria-valuenow', this.v.toFixed(2));
    if (emit && this.change) this.change(this.v);
  }
  draw(v) {
    if (this.vertical) this.handle.style.top = `calc(4px + ${(1 - v)} * (100% - 8px))`;
    else this.handle.style.left = `calc(6px + ${v} * (100% - 12px))`;
  }
}

// crossfader: in the middle, both decks are at full volume
let xfPos = 0, xfTarget = null;
function applyXf() {
  if (transition) return;
  const now = ctx.currentTime;
  A.xf.gain.setTargetAtTime(clamp(2 * (1 - xfPos), 0, 1), now, 0.012);
  B.xf.gain.setTargetAtTime(clamp(2 * xfPos, 0, 1), now, 0.012);
}
function xfTo(x) { xfTarget = x; }
const xfSlider = new Slider($('#xf'), { value: 0, reset: 0.5, change: v => { xfTarget = null; xfPos = v; applyXf(); } });

// --- building the decks
const ICON_PLAY = '<svg viewBox="0 0 12 12"><path d="M2 1l9 5-9 5z"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 12 12"><path d="M2 1h3v10H2zM7 1h3v10H7z"/></svg>';
const ICON_START = '<svg viewBox="0 0 12 12"><path d="M1 1h2v10H1zM11 1v10L4 6z"/></svg>';
let draggedId = null;
for (const d of DECKS) {
  const el = d.el = $(`#deck-${d.key}`);
  el.innerHTML = `
    <div class="head"><span class="letter">${d.key}</span>
      <div class="info"><b class="title"></b><small class="sub"></small></div>
      <div class="figures"><div><span class="bpm">—</span> <small>bpm</small></div><small class="tempo">±0.0 %</small> · <small class="left">0:00</small></div></div>
    <canvas class="zoom" data-i18n-aria="deck.wave"></canvas>
    <canvas class="overview" data-i18n-aria="deck.overview"></canvas>
    <div class="controls">
      <button class="round play" data-i18n-aria="deck.play">${ICON_PLAY}</button>
      <button class="round small start" data-i18n-aria="deck.start">${ICON_START}</button>
      <button class="btn sync" data-i18n="deck.sync" data-i18n-title="deck.sync.title">sync</button>
      <div class="knobs"></div>
      <div class="volume"><div class="vu"><i></i></div><div class="slider v" role="slider" tabindex="0"><div class="handle"></div></div></div>
    </div>`;
  d.ui = {
    title: el.querySelector('.title'), sub: el.querySelector('.sub'), bpm: el.querySelector('.bpm'),
    tempo: el.querySelector('.tempo'), left: el.querySelector('.left'), play: el.querySelector('.play'),
    zoom: el.querySelector('.zoom'), overview: el.querySelector('.overview'), vu: el.querySelector('.vu i'),
    volume: el.querySelector('.slider'),
  };
  const box = el.querySelector('.knobs');
  d.knobs = {
    low: new Knob(box, { label: 'knob.low', change: v => { d.knob.low = v; d.applyKnobs(); } }),
    mid: new Knob(box, { label: 'knob.mid', change: v => { d.knob.mid = v; d.applyKnobs(); } }),
    high: new Knob(box, { label: 'knob.high', change: v => { d.knob.high = v; d.applyKnobs(); } }),
    filter: new Knob(box, { label: 'knob.filter', change: v => { d.knob.filter = v; d.applyKnobs(); } }),
  };
  d.volSlider = new Slider(d.ui.volume, { vertical: true, value: 0.9, reset: 0.9,
    change: v => { d.knob.vol = v; d.vol.gain.setTargetAtTime(Math.pow(v, 1.6), ctx.currentTime, 0.015); } });
  d.ui.play.onclick = () => togglePlay(d);
  el.querySelector('.start').onclick = () => {
    if (transition && (transition.out === d || transition.inc === d)) return;
    d.seek(d.analysis ? Math.max(0, d.entryPoint(false)) : 0);
  };
  el.querySelector('.sync').onclick = () => d.sync();
  d.ui.overview.addEventListener('pointerdown', e => {
    if (!d.buffer || (transition && (transition.out === d || transition.inc === d))) return;
    const r = d.ui.overview.getBoundingClientRect();
    d.seek(clamp((e.clientX - r.left) / r.width, 0, 1) * d.duration());
  });
  // drag a song from the playlist onto a deck
  el.addEventListener('dragover', e => { if (draggedId) { e.preventDefault(); el.style.borderColor = 'var(--ember)'; } });
  el.addEventListener('dragleave', () => { el.style.borderColor = ''; });
  el.addEventListener('drop', e => { el.style.borderColor = ''; if (draggedId) { e.preventDefault(); load(d, draggedId, { manual: true }); } });
}

function updateDecks() {
  for (const d of DECKS) {
    const p = d.track;
    d.el.classList.toggle('master', d === master && !!p);
    d.ui.play.classList.toggle('playing', d.playing);
    d.ui.play.innerHTML = d.playing ? ICON_PAUSE : ICON_PLAY;
    d.ui.play.setAttribute('aria-label', t(d.playing ? 'deck.pause' : 'deck.play'));
    d.ui.volume.setAttribute('aria-label', t('deck.volume', { deck: d.key }));
    if (d.loading) {
      const q = tracks.get(d.loading);
      d.ui.title.textContent = q ? splitName(q.name)[0] : '…';
      d.ui.sub.textContent = t('deck.loading');
    } else if (p) {
      const [title, artist] = splitName(p.name);
      d.ui.title.textContent = title;
      d.ui.sub.textContent = artist || (p.source ? t('deck.converted') : ' ');
    } else {
      d.ui.title.textContent = t('deck.empty');
      d.ui.sub.textContent = t('deck.empty_sub');
    }
  }
}

// --- transition cards
const cardsEl = $('#cards');
function points(arr, last) {
  const a = arr.map(([x, v]) => `${(4 + x * 80).toFixed(1)},${(27 - v * 23).toFixed(1)}`);
  if (last) { const [, v] = arr[arr.length - 1]; a.push(`${(4 + 1.15 * 80).toFixed(1)},${(27 - v * 23).toFixed(1)}`); }
  return a.join(' ');
}
function buildCards() {
  cardsEl.innerHTML = TRANSITIONS.map((x, i) => `
  <button class="card" data-id="${x.id}" aria-pressed="false" title="${esc(transLong(x.id))}: ${esc(t(`transition.${x.id}.desc`))} (${(i + 1) % 10})">
    <svg viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true">
      ${x.c.x ? `<polyline class="x" points="${points(x.c.x)}"/>` : ''}
      <polyline class="o" points="${points(x.c.o)}"/><polyline class="i" points="${points(x.c.i, true)}"/>
    </svg><span>${esc(transName(x.id))}</span><i class="star">✦</i></button>`).join('');
  updateCards();
}
const BEAT_CHOICES = [4, 8, 16, 32, 64];
$('#beats').innerHTML = BEAT_CHOICES.map(n => `<button data-n="${n}" aria-pressed="false">${n}</button>`).join('');
function chooseTransition(id) {
  cfg.best = false; cfg.transition = id; cfg.beats = TRANS[id].beats;
  saveSettings(); updateCards();
}
cardsEl.addEventListener('click', e => { const c = e.target.closest('.card'); if (c) chooseTransition(c.dataset.id); });
$('#beats').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const sel = currentChoice();
  cfg.best = false; cfg.transition = sel.id; cfg.beats = +b.dataset.n;
  saveSettings(); updateCards();
});
function updateCards() {
  const sel = currentChoice();
  cardsEl.querySelectorAll('.card').forEach(c => {
    c.setAttribute('aria-pressed', c.dataset.id === sel.id);
    c.classList.toggle('advised', !!advice && advice.id === c.dataset.id);
    c.classList.toggle('active', !!transition && transition.P.id === c.dataset.id);
  });
  $('#beats').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', +b.dataset.n === sel.beats));
  $('#best').setAttribute('aria-pressed', cfg.best);
  $('#automix').setAttribute('aria-pressed', autoMix);
  updateDurationText();
}
function updateAdvice() {
  const out = master && master.track ? master : (A.track ? A : null);
  const inc = out ? other(out) : null;
  const el = $('#advice');
  if (out && inc && inc.track) {
    advice = bestTransition(out, inc);
    el.innerHTML = `<span style="color:#ff6b5e">✦</span> ` + tHtml('advice.line', { name: transLong(advice.id), beats: advice.beats })
      + ' ' + esc(reasonText(advice));
    el.title = el.textContent;
  } else {
    advice = null;
    el.textContent = t('advice.empty');
  }
  updateCards();
}
function updateDurationText() {
  const sel = currentChoice(), ref = master && master.analysis ? master : null;
  let s = '';
  if (autoMix && ref && ref.playing && !transition && other(ref).buffer) {
    const left = (exitPoint(ref, sel) - ref.position()) / ref.rate;
    if (left > 0) s = t('duration.next', { time: clock(left) });
  } else if (ref) s = t('duration.seconds', { s: Math.round(sel.beats * ref.period() / ref.rate) });
  if ($('#duration-text').textContent !== s) $('#duration-text').textContent = s;
}

// =================================================================== deck waveforms
function fitCanvas(c) {
  const r = c.getBoundingClientRect(), dpr = Math.min(2, devicePixelRatio || 1);
  const w = Math.max(1, Math.round(r.width * dpr)), h = Math.max(1, Math.round(r.height * dpr));
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; return true; }
  return false;
}
const ECRU = [232, 224, 211], EMBER = [255, 92, 82];
const mix = (k, al = 1) => `rgba(${Math.round(ECRU[0] + (EMBER[0] - ECRU[0]) * k)},${Math.round(ECRU[1] + (EMBER[1] - ECRU[1]) * k)},${Math.round(ECRU[2] + (EMBER[2] - ECRU[2]) * k)},${al})`;
function drawZoom(d) {
  const c = d.ui.zoom; fitCanvas(c);
  const g = c.getContext('2d'), w = c.width, h = c.height, mid = h / 2;
  g.clearRect(0, 0, w, h);
  if (!d.zoom) { g.fillStyle = 'rgba(232,224,211,.12)'; g.fillRect(0, mid, w, 1); return; }
  const pos = d.heard(), span = 9, pxs = w / span, z = d.zoom, n = z.amp.length;
  const step = Math.max(1, Math.round(w / 420));
  for (let x = 0; x < w; x += step) {
    const t1 = pos + (x - w / 2) / pxs, t2 = pos + (x + step - w / 2) / pxs;
    let b1 = Math.floor(t1 * 100), b2 = Math.max(b1 + 1, Math.floor(t2 * 100));
    if (b2 <= 0 || b1 >= n) continue;
    b1 = Math.max(0, b1); b2 = Math.min(n, b2);
    let m = 0, bs = 0;
    for (let b = b1; b < b2; b++) { if (z.amp[b] > m) m = z.amp[b]; bs += z.bass[b]; }
    bs /= (b2 - b1);
    const hh = Math.max(1, m * (mid - 3));
    g.fillStyle = mix(bs, t1 < pos ? 0.42 : 0.95);
    g.fillRect(x, mid - hh, Math.max(1, step - (step > 2 ? 1 : 0)), hh * 2);
  }
  if (d.analysis) {   // beat grid, bars stronger
    const P = d.period(), b0 = d.analysis.bar0;
    const k0 = Math.ceil((pos - span / 2 - b0) / P), k1 = Math.floor((pos + span / 2 - b0) / P);
    for (let k = k0; k <= k1; k++) {
      const x = w / 2 + (b0 + k * P - pos) * pxs, bar = ((k % 4) + 4) % 4 === 0;
      g.fillStyle = bar ? 'rgba(232,224,211,.4)' : 'rgba(232,224,211,.14)';
      if (bar) g.fillRect(x, 0, 1, h);
      else { g.fillRect(x, 0, 1, h * 0.12); g.fillRect(x, h * 0.88, 1, h * 0.12); }
    }
  }
  if (autoMix && d === master && !transition && d.analysis) {   // where the auto mix will leave
    const s = exitPoint(d, currentChoice()), x = w / 2 + (s - pos) * pxs, k = w / Math.max(1, c.clientWidth);
    if (x > 0 && x < w) {
      g.fillStyle = 'rgba(255,92,82,.9)'; g.fillRect(x, 0, 2, h);
      g.font = `${11 * k}px Archivo`; g.fillText(t('deck.exit'), x + 5, 12 * k);
    }
  }
  g.fillStyle = '#ff5c52'; g.shadowColor = '#C4161C'; g.shadowBlur = 10;
  g.fillRect(w / 2 - 1, 0, 2, h); g.shadowBlur = 0;
}
function drawOverview(d) {
  const c = d.ui.overview, resized = fitCanvas(c);
  const g = c.getContext('2d'), w = c.width, h = c.height;
  if (!d.zoom) { g.clearRect(0, 0, w, h); return; }
  if (!d.overview || resized || d.overview.width !== w) {   // the static waveform, drawn once
    const o = d.overview = document.createElement('canvas'); o.width = w; o.height = h;
    const og = o.getContext('2d'), z = d.zoom, n = z.amp.length;
    for (let x = 0; x < w; x++) {
      const b1 = Math.floor(x * n / w), b2 = Math.max(b1 + 1, Math.floor((x + 1) * n / w));
      let m = 0; for (let b = b1; b < b2; b++) if (z.amp[b] > m) m = z.amp[b];
      const hh = Math.max(1, m * h * 0.5);
      og.fillStyle = '#fff'; og.fillRect(x, h / 2 - hh, 1, hh * 2);
    }
  }
  g.clearRect(0, 0, w, h);
  const xp = d.heard() / d.duration() * w;
  g.globalAlpha = 0.28; g.drawImage(d.overview, 0, 0);
  g.save(); g.beginPath(); g.rect(0, 0, xp, h); g.clip(); g.globalAlpha = 0.85; g.drawImage(d.overview, 0, 0); g.restore();
  g.globalAlpha = 1;
  g.globalCompositeOperation = 'source-atop'; g.fillStyle = d === B ? 'rgba(255,92,82,.55)' : 'rgba(232,224,211,.15)';
  g.fillRect(0, 0, xp, h); g.globalCompositeOperation = 'source-over';
  if (autoMix && d === master && !transition && d.analysis) {
    g.fillStyle = '#ff5c52'; g.fillRect(exitPoint(d, currentChoice()) / d.duration() * w, 0, 2, h);
  }
  g.fillStyle = '#fff'; g.fillRect(xp - 1, 0, 2, h);
}

// =================================================================== visualizer
const cv = $('#visu'), gv = cv.getContext('2d');
const freq = new Uint8Array(analyser.frequencyBinCount), wave = new Float32Array(analyser.fftSize);
const NB = 96, edges = [];
for (let b = 0; b <= NB; b++) {
  const f = 32 * Math.pow(16000 / 32, b / NB);
  edges.push(Math.max(1, Math.round(f / (ctx.sampleRate / 2) * analyser.frequencyBinCount)));
}
const bands = new Float32Array(NB), peaks = new Float32Array(NB);
const MODES = ['spectrum', 'ring', 'line'];
let pulse = 0, flash = 0, spin = 0, lastBeat = null, sparks = [];
function drawVisualizer(dt) {
  const resized = fitCanvas(cv);
  const W = cv.width, H = cv.height, dpr = W / Math.max(1, cv.clientWidth);
  analyser.getByteFrequencyData(freq);
  analyser.getFloatTimeDomainData(wave);
  for (let b = 0; b < NB; b++) {
    let s = 0, n = 0;
    for (let i = edges[b]; i < Math.max(edges[b] + 1, edges[b + 1]); i++) { s += freq[i]; n++; }
    const v = Math.pow(s / n / 255, 1.35) * (0.85 + b / NB * 0.5);
    bands[b] = v;
    peaks[b] = Math.max(v, peaks[b] - dt * 0.35);
  }
  let low = 0; for (let b = 0; b < 10; b++) low += bands[b]; low /= 10;
  // share of each deck: ecru (a) → ember (b)
  const level = d => { d.meter.getFloatTimeDomainData(d.meterData); let s = 0; for (const v of d.meterData) s += v * v; return Math.sqrt(s / d.meterData.length); };
  const la = level(A), lb = level(B), k = la + lb > 1e-4 ? lb / (la + lb) : (master === B ? 1 : 0);
  A.ui.vu.style.height = Math.min(100, la * 320) + '%';
  B.ui.vu.style.height = Math.min(100, lb * 320) + '%';
  // beats of the leading deck
  const m = master && master.playing && master.analysis ? master : null;
  if (m) {
    const idx = Math.floor((m.heard() - m.analysis.bar0) / m.period());
    if (idx !== lastBeat) {
      lastBeat = idx; pulse = 1;
      const pos = ((idx % 4) + 4) % 4;
      document.querySelectorAll('.beats i').forEach((p, i) => { p.classList.toggle('on', i <= pos); p.classList.toggle('one', i === 0); });
      const n = Math.round(3 + low * 16);
      for (let i = 0; i < n && sparks.length < 260; i++) sparks.push({
        x: Math.random() * W, y: H + 4, vx: (Math.random() - 0.5) * 0.6 * dpr,
        vy: -(1.2 + Math.random() * 2.4 + low * 3) * dpr, life: 1, size: (1 + Math.random() * 2.2) * dpr, k: Math.random() < k ? 1 : 0 });
    }
  } else if (lastBeat !== null) {
    lastBeat = null;
    document.querySelectorAll('.beats i').forEach(p => p.classList.remove('on', 'one'));
  }
  pulse *= Math.pow(0.02, dt);
  flash *= Math.pow(0.004, dt);
  for (let i = visualEvents.length - 1; i >= 0; i--) {
    if (ctx.currentTime - latency() >= visualEvents[i].t) {
      visualEvents.splice(i, 1); flash = 1;
      for (let j = 0; j < 60 && sparks.length < 320; j++) sparks.push({
        x: W / 2 + (Math.random() - 0.5) * W * 0.5, y: H * 0.6, vx: (Math.random() - 0.5) * 6 * dpr,
        vy: -(Math.random() * 5 + 1) * dpr, life: 1, size: (1.5 + Math.random() * 2.5) * dpr, k: 1 });
    }
  }
  const mode = cfg.visualizer;
  if (mode === 'line' && !resized) { gv.fillStyle = 'rgba(3,3,3,.2)'; gv.fillRect(0, 0, W, H); }
  else { gv.fillStyle = '#030303'; gv.fillRect(0, 0, W, H); }
  const glow = gv.createRadialGradient(W / 2, H * 1.05, 0, W / 2, H * 1.05, Math.max(W, H) * 0.75);
  glow.addColorStop(0, `rgba(196,22,28,${0.1 + low * 0.45 + pulse * 0.12})`);
  glow.addColorStop(0.55, `rgba(58,13,12,${0.08 + low * 0.15})`);
  glow.addColorStop(1, 'rgba(0,0,0,0)');
  gv.fillStyle = glow; gv.fillRect(0, 0, W, H);

  gv.save();
  if (mode === 'spectrum') {
    const base = H * 0.64, maxH = H * 0.5 * (1 + pulse * 0.06), bw = W / 2 / NB;
    const bars = new Path2D(), mirror = new Path2D();
    for (let b = 0; b < NB; b++) {
      const hgt = Math.max(1 * dpr, bands[b] * maxH), x1 = W / 2 + b * bw, x2 = W / 2 - (b + 1) * bw, l = Math.max(1, bw - 1.5 * dpr);
      bars.rect(x1, base - hgt, l, hgt); bars.rect(x2, base - hgt, l, hgt);
      mirror.rect(x1, base + 2 * dpr, l, hgt * 0.32); mirror.rect(x2, base + 2 * dpr, l, hgt * 0.32);
    }
    const grad = gv.createLinearGradient(0, base - maxH, 0, base);
    grad.addColorStop(0, mix(Math.min(1, k + 0.55))); grad.addColorStop(1, mix(k * 0.6, 0.9));
    gv.shadowColor = k > 0.5 ? '#C4161C' : 'rgba(232,224,211,.6)'; gv.shadowBlur = (10 + pulse * 18) * dpr;
    gv.fillStyle = grad; gv.fill(bars);
    gv.shadowBlur = 0; gv.fillStyle = mix(k, 0.12); gv.fill(mirror);
    gv.fillStyle = '#ff5c52';
    for (let b = 0; b < NB; b++) {
      const y = base - peaks[b] * maxH - 3 * dpr, l = Math.max(1, bw - 1.5 * dpr);
      gv.fillRect(W / 2 + b * bw, y, l, 1.5 * dpr); gv.fillRect(W / 2 - (b + 1) * bw, y, l, 1.5 * dpr);
    }
    gv.fillStyle = 'rgba(232,224,211,.25)'; gv.fillRect(0, base, W, 1 * dpr);
  } else if (mode === 'ring') {
    spin += dt * (0.12 + low * 0.5);
    const cx = W / 2, cy = H * 0.5, R0 = Math.min(W, H) * 0.2 * (1 + low * 0.3 + pulse * 0.06);
    const rays = new Path2D(), N = NB * 2;
    for (let i = 0; i < N; i++) {
      const b = i < NB ? i : N - 1 - i, a = spin + i / N * Math.PI * 2, l = bands[b] * Math.min(W, H) * 0.32 + 1.5 * dpr;
      rays.moveTo(cx + Math.cos(a) * R0, cy + Math.sin(a) * R0);
      rays.lineTo(cx + Math.cos(a) * (R0 + l), cy + Math.sin(a) * (R0 + l));
    }
    gv.lineWidth = 2.2 * dpr; gv.strokeStyle = mix(k); gv.shadowColor = '#C4161C'; gv.shadowBlur = (8 + pulse * 22) * dpr;
    gv.stroke(rays); gv.shadowBlur = 0;
    const o = new Path2D(), M = 256;
    for (let i = 0; i <= M; i++) {
      const s = wave[Math.floor(i / M * (wave.length - 1))], a = i / M * Math.PI * 2 - spin * 0.5, r = R0 * (0.78 + s * 0.45);
      i ? o.lineTo(cx + Math.cos(a) * r, cy + Math.sin(a) * r) : o.moveTo(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
    }
    gv.lineWidth = 1.5 * dpr; gv.strokeStyle = 'rgba(232,224,211,.75)'; gv.stroke(o);
    const disc = gv.createRadialGradient(cx, cy, 0, cx, cy, R0 * 0.7);
    disc.addColorStop(0, `rgba(58,13,12,${0.6 + pulse * 0.4})`); disc.addColorStop(1, 'rgba(3,3,3,0)');
    gv.fillStyle = disc; gv.beginPath(); gv.arc(cx, cy, R0 * 0.7, 0, Math.PI * 2); gv.fill();
    if (master && master.track) {
      gv.fillStyle = master === B ? '#ff6b5e' : '#E8E0D3';
      gv.font = `${Math.round(R0 * 0.75)}px "Jacquard 24"`; gv.textAlign = 'center'; gv.textBaseline = 'middle';
      gv.fillText(master.key, cx, cy + R0 * 0.04);
    }
    if (pulse > 0.02) {
      gv.strokeStyle = `rgba(196,22,28,${pulse * 0.7})`; gv.lineWidth = 2 * dpr;
      gv.beginPath(); gv.arc(cx, cy, R0 + (1 - pulse) * Math.max(W, H) * 0.35, 0, Math.PI * 2); gv.stroke();
    }
  } else {   // line: oscilloscope with a trail
    const amp = H * 0.4 * (1 + pulse * 0.25), N = wave.length;
    gv.beginPath();
    for (let x = 0; x <= W; x += 2 * dpr) {
      const y = H / 2 + wave[Math.floor(x / W * (N - 1))] * amp;
      x ? gv.lineTo(x, y) : gv.moveTo(x, y);
    }
    gv.lineWidth = 2 * dpr; gv.strokeStyle = mix(k); gv.shadowColor = '#C4161C'; gv.shadowBlur = (12 + pulse * 20) * dpr;
    gv.stroke(); gv.shadowBlur = 0;
    gv.beginPath();
    for (let b = 0; b < NB; b++) {
      const x = b / (NB - 1) * W, y = H / 2 - bands[b] * H * 0.33;
      b ? gv.lineTo(x, y) : gv.moveTo(x, y);
    }
    gv.lineWidth = 1 * dpr; gv.strokeStyle = 'rgba(196,22,28,.55)'; gv.stroke();
  }
  gv.restore();

  // embers rising on the beat
  gv.save(); gv.globalCompositeOperation = 'lighter';
  for (let i = sparks.length - 1; i >= 0; i--) {
    const p = sparks[i];
    p.x += p.vx * dt * 60; p.y += p.vy * dt * 60; p.vy *= Math.pow(0.992, dt * 60); p.life -= dt * 0.42;
    if (p.life <= 0 || p.y < -10) { sparks.splice(i, 1); continue; }
    gv.fillStyle = p.k ? `rgba(255,${90 + Math.round(p.life * 80)},70,${p.life * 0.85})` : `rgba(232,224,211,${p.life * 0.7})`;
    gv.fillRect(p.x, p.y, p.size, p.size * 2.2);
  }
  gv.restore();

  // during a transition, a curtain of light sweeps the stage
  if (transition && ctx.currentTime >= transition.t0) {
    const pr = clamp((ctx.currentTime - transition.t0) / transition.D, 0, 1), x = pr * W;
    const gr = gv.createLinearGradient(x - W * 0.12, 0, x, 0);
    gr.addColorStop(0, 'rgba(196,22,28,0)'); gr.addColorStop(1, 'rgba(196,22,28,.28)');
    gv.fillStyle = gr; gv.fillRect(x - W * 0.12, 0, W * 0.12, H);
    gv.fillStyle = 'rgba(255,120,110,.9)'; gv.fillRect(x - 1 * dpr, 0, 2 * dpr, H);
  }
  if (flash > 0.01) { gv.fillStyle = `rgba(255,255,255,${flash * 0.22})`; gv.fillRect(0, 0, W, H); }
}

// =================================================================== display loop
let prevTs = performance.now(), textTs = 0;
function frame(ts) {
  const dt = Math.min(0.1, (ts - prevTs) / 1000); prevTs = ts;
  try {
    drawVisualizer(dt);
    for (const d of DECKS) { drawZoom(d); drawOverview(d); }
    if (transition) {   // the crossfader moves on its own
      const pr = clamp((ctx.currentTime - transition.t0) / transition.D, 0, 1);
      xfPos = transition.x0 + (transition.x1 - transition.x0) * pr;
      xfSlider.draw(xfPos); xfSlider.locked = true; $('#xf').classList.add('auto');
      $('#progress').style.width = pr * 100 + '%';
    } else {
      if (xfSlider.locked) { xfSlider.locked = false; $('#xf').classList.remove('auto'); $('#progress').style.width = '0'; }
      if (xfTarget !== null) {
        xfPos += (xfTarget - xfPos) * Math.min(1, dt * 9);
        if (Math.abs(xfTarget - xfPos) < 0.005) { xfPos = xfTarget; xfTarget = null; }
        xfSlider.draw(xfPos); applyXf();
      }
    }
    // knobs turn on their own during transitions
    for (const d of DECKS) {
      for (const [name, kn] of Object.entries(d.knobs)) {
        kn.el.classList.toggle('auto', d.auto);
        if (d.auto) kn.draw(name === 'filter' ? knobOfFreqs(d.lp.frequency.value, d.hp.frequency.value) : knobOfDb(d[name].gain.value));
        else if (kn.wasAuto) kn.draw(kn.v);
        kn.wasAuto = d.auto;
      }
    }
    if (ts - textTs > 100) {   // texts, 10 times per second
      textTs = ts;
      for (const d of DECKS) {
        d.ui.bpm.textContent = d.analysis ? (d.bpm() * d.rate).toFixed(1) : '—';
        const g = (d.rate - 1) * 100;
        d.ui.tempo.textContent = Math.abs(g) < 0.05 ? '±0.0 %' : (g > 0 ? '+' : '−') + Math.abs(g).toFixed(1) + ' %';
        d.ui.left.textContent = d.buffer ? '−' + clock(d.duration() - d.heard()) : '0:00';
      }
      const m = master && master.track ? master : null;
      $('#stage-deck').textContent = m ? t('stage.deck', { deck: m.key, pos: clock(m.heard()), length: clock(m.duration()) }) : t('stage.no_deck');
      $('#stage-title').textContent = m ? splitName(m.track.name)[0] : '—';
      $('#stage-bpm').textContent = m && m.analysis ? Math.round(m.bpm() * m.rate) : '—';
      updateDurationText();
      if (rec) $('#rec-text').textContent = clock((performance.now() - rec.start) / 1000);
    }
    let heard = master;
    if (transition && ctx.currentTime > transition.t0 + transition.D * 0.5) heard = transition.inc;
    if (lyricsFollow && heard && heard.track && heard.track.id !== lyricsId) showLyrics(heard.track.id, true);
    karaoke();
    stageLyrics(heard);
  } catch (e) { console.error(e); }
  requestAnimationFrame(frame);
}

// =================================================================== recording the mix
let rec = null;
function toggleRecording() {
  wake();
  if (rec) { rec.r.stop(); return; }
  const type = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
  const chunks = [];
  const r = new MediaRecorder(recordOut.stream, { mimeType: type, audioBitsPerSecond: 256000 });
  r.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
  r.onstop = async () => {
    rec = null;
    $('#rec').setAttribute('aria-pressed', 'false'); $('#rec-text').textContent = t('header.record');
    toast(t('toast.rec_converting'));
    try {
      const res = await (await fetch(`/recording?t=${TOKEN}&ext=webm`, { method: 'POST', body: new Blob(chunks, { type }) })).json();
      if (res.ok) toast(t('toast.rec_saved', { name: res.name }), { action: [t('toast.open'), () => api('open_folder', { path: res.path })], duration: 10000 });
      else toast(t('toast.rec_failed'), { error: true });
    } catch (e) { toast(t('toast.rec_failed'), { error: true }); }
  };
  r.start(1000);
  rec = { r, start: performance.now() };
  $('#rec').setAttribute('aria-pressed', 'true');
  toast(t('toast.rec_started'));
}

// =================================================================== listeners
$('#import').onclick = importFiles;
$('#import2').onclick = importFiles;
$('#files').onchange = e => { filesInMemory(e.target.files); e.target.value = ''; };
$('#rec').onclick = toggleRecording;
$('#launch').onclick = () => startTransition();
$('#best').onclick = () => {
  cfg.best = !cfg.best; saveSettings(); updateAdvice();
  if (cfg.best && advice) toast(`✦ ${transLong(advice.id)}: ${reasonText(advice)}`, { duration: 6000 });
};
$('#automix').onclick = toggleAutoMix;
function toggleAutoMix() {
  autoMix = !autoMix; updateCards();
  if (autoMix) {
    toast(cfg.best ? t('toast.automix_best') : t('toast.automix_with', { name: transLong(cfg.transition) }));
    if (!A.playing && !B.playing) togglePlay(master || A);
    else prepareNext();
  } else toast(t('toast.automix_off'));
}
$('#smooth').onclick = smoothOrder;
let clearArmed = null;
$('#clear').onclick = () => {
  if (!clearArmed) {   // a second click within 3 s confirms
    $('#clear').textContent = t('list.clear_confirm');
    clearArmed = setTimeout(() => { clearArmed = null; $('#clear').textContent = t('list.clear'); }, 3000);
    return;
  }
  clearTimeout(clearArmed); clearArmed = null; $('#clear').textContent = t('list.clear');
  const keep = new Set(DECKS.filter(d => d.playing && d.track).map(d => d.track.id));
  for (const id of [...tracks.keys()]) if (!keep.has(id)) { tracks.delete(id); if (!id.startsWith('m')) api('remove', { id }); }
  order = order.filter(id => keep.has(id));
  for (const d of DECKS) if (!d.playing && d.track && !keep.has(d.track.id)) { d.track = d.buffer = d.analysis = d.zoom = null; }
  renderList(); updateDecks(); updateAdvice();
};
$('#search').addEventListener('input', renderList);

// playlist: double-click, row buttons, drag to reorder
const listEl = $('#list');
listEl.addEventListener('dblclick', e => {
  const li = e.target.closest('li[data-id]');
  if (!li || e.target.closest('.act')) return;
  const d = freeDeck();
  if (!d) return toast(t('toast.both_playing'));
  load(d, li.dataset.id, { manual: true });
});
listEl.addEventListener('click', e => {
  const b = e.target.closest('button[data-a]'); if (!b) return;
  const id = b.closest('li').dataset.id, a = b.dataset.a;
  if (a === 'a' || a === 'b') load(a === 'a' ? A : B, id, { manual: true });
  if (a === 'lyrics') showLyrics(id, false);
  if (a === 'x') {
    if (DECKS.some(d => d.playing && d.track && d.track.id === id)) return toast(t('toast.song_playing'));
    tracks.delete(id); order = order.filter(i => i !== id);
    for (const d of DECKS) if (d.track && d.track.id === id) { d.track = d.buffer = d.analysis = d.zoom = null; }
    if (!id.startsWith('m')) api('remove', { id });
    renderList(); updateDecks(); updateAdvice(); prepareNext();
  }
});
listEl.addEventListener('dragstart', e => {
  const li = e.target.closest('li[data-id]'); if (!li) return;
  draggedId = li.dataset.id; li.classList.add('dragging');
  e.dataTransfer.setData('text/plain', draggedId); e.dataTransfer.effectAllowed = 'move';
});
listEl.addEventListener('dragend', () => { draggedId = null; listEl.querySelectorAll('.dragging,.target').forEach(l => l.classList.remove('dragging', 'target')); });
listEl.addEventListener('dragover', e => {
  if (!draggedId) return;
  e.preventDefault();
  listEl.querySelectorAll('.target').forEach(l => l.classList.remove('target'));
  const li = e.target.closest('li[data-id]'); if (li) li.classList.add('target');
});
listEl.addEventListener('drop', e => {
  if (!draggedId) return;
  e.preventDefault(); e.stopPropagation();
  const li = e.target.closest('li[data-id]'), moved = draggedId;
  draggedId = null;
  order = order.filter(i => i !== moved);
  const k = li ? order.indexOf(li.dataset.id) : order.length;
  order.splice(k < 0 ? order.length : k, 0, moved);
  api('order', { ids: order.filter(id => !tracks.get(id).memory) });
  renderList(); prepareNext();
});

// lyrics: click a line to jump to that moment of the song
$('#lyrics-text').addEventListener('click', e => {
  const p = e.target.closest('p[data-s]'); if (!p) return;
  const d = deckOf(lyricsId);
  if (!d || (transition && (transition.out === d || transition.inc === d))) return;
  d.seek(Math.max(0, +p.dataset.s - 0.25));
});
$('#follow').onclick = () => { lyricsFollow = true; lyricsId = null; };
$('#open-lyrics').onclick = () => api('open_lyrics', { id: lyricsId });
$('#redo').onclick = async () => {
  const p = tracks.get(lyricsId); if (!p) return;
  await api('redo_lyrics', { id: p.id });
  p.lyrics = 'queued'; lyricsCache.delete(p.id);
  renderLyrics(); updateRow(p.id); pollSoon();
  toast(t('toast.redo'));
};

// stage
function updateStageButtons() {
  $('#visu-mode').textContent = t('visualizer.' + cfg.visualizer);
  $('#stage-lyrics-button').setAttribute('aria-pressed', cfg.stage_lyrics);
  $('#stage-button').textContent = t(document.body.classList.contains('stage-mode') ? 'stage.exit' : 'stage.fullscreen');
}
$('#visu-mode').onclick = () => { cfg.visualizer = MODES[(MODES.indexOf(cfg.visualizer) + 1) % MODES.length]; updateStageButtons(); saveSettings(); };
$('#stage-lyrics-button').onclick = () => { cfg.stage_lyrics = !cfg.stage_lyrics; updateStageButtons(); saveSettings(); };
function toggleStage() {
  document.body.classList.toggle('stage-mode');
  api('fullscreen').catch(() => {});
  updateStageButtons();
}
$('#stage-button').onclick = toggleStage;

// settings panel
const settingsPanel = $('#settings');
$('#settings-button').onclick = e => {
  e.stopPropagation();
  settingsPanel.hidden = !settingsPanel.hidden;
  $('#settings-button').setAttribute('aria-expanded', !settingsPanel.hidden);
};
document.addEventListener('pointerdown', e => {
  if (!settingsPanel.hidden && !settingsPanel.contains(e.target) && !$('#settings-button').contains(e.target)) {
    settingsPanel.hidden = true; $('#settings-button').setAttribute('aria-expanded', 'false');
  }
});
const SHORTCUTS = [['key.space', 'shortcut.play'], ['t', 'shortcut.transition'], ['m', 'shortcut.automix'],
  ['b', 'shortcut.best'], ['1 … 0', 'shortcut.pick'], ['v', 'shortcut.visualizer'], ['f', 'shortcut.fullscreen'],
  ['p', 'shortcut.stage_lyrics'], ['r', 'shortcut.record'], ['ctrl o', 'shortcut.import']];
function updateSettingsUI() {
  const yesNo = (el, on) => { el.setAttribute('aria-pressed', on); el.textContent = t(on ? 'common.yes' : 'common.no'); };
  yesNo($('#opt-lyrics'), cfg.lyrics);
  yesNo($('#opt-normalize'), cfg.normalize);
  $('#opt-model').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', b.dataset.v === cfg.lyrics_model));
  $('#shortcuts').innerHTML = SHORTCUTS.map(([k, label]) =>
    `<span><kbd>${esc(k.startsWith('key.') ? t(k) : k)}</kbd>${esc(t(label))}</span>`).join(' · ');
  updateStageButtons();
}
$('#opt-lyrics').onclick = () => { cfg.lyrics = !cfg.lyrics; updateSettingsUI(); saveSettings(); updateStatus(); pollSoon(); };
$('#opt-normalize').onclick = () => {
  cfg.normalize = !cfg.normalize; updateSettingsUI(); saveSettings();
  for (const d of DECKS) if (d.analysis) { d.trim = trimOf(d.analysis); d.input.gain.setTargetAtTime(d.trim, ctx.currentTime, 0.05); }
};
$('#opt-model').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  cfg.lyrics_model = b.dataset.v; updateSettingsUI(); saveSettings();
});
$('#opt-folder').onclick = () => api('open_folder');

// interface language switcher
const langSelect = $('#ui-lang');
langSelect.innerHTML = UI_CODES.map(c => `<option value="${c}">${esc(UI_NAMES[c] || c)}</option>`).join('');
langSelect.value = uiLang;
langSelect.onchange = () => { uiLang = langSelect.value; cfg.ui_language = uiLang; saveSettings(); retranslate(); };
/** Rewrite every text on screen in the new language, keeping the state of the page. */
function retranslate() {
  translatePage();
  for (const d of DECKS) for (const kn of Object.values(d.knobs)) kn.translate();
  buildCards(); updateAdvice(); updateDecks(); renderList(); updateStatus(); renderLyrics(); updateSettingsUI();
  if (rec === null) $('#rec-text').textContent = t('header.record');
  $('#clear').textContent = t('list.clear');
}

// files dropped from the file explorer
let dragDepth = 0;
const hasFiles = e => e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
addEventListener('dragenter', e => { if (hasFiles(e)) { dragDepth++; $('#drop').classList.add('on'); } });
addEventListener('dragleave', e => { if (hasFiles(e) && --dragDepth <= 0) { dragDepth = 0; $('#drop').classList.remove('on'); } });
addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
addEventListener('drop', e => {
  if (!hasFiles(e)) return;
  dragDepth = 0; $('#drop').classList.remove('on');
  e.preventDefault();
  const files = [...e.dataTransfer.files];
  if (!files.length) return;
  if (window.pywebview) {   // mix.py receives the full paths; fallback if nothing comes back
    const me = lastDrop = Date.now();
    setTimeout(() => { if (lastDrop === me) filesInMemory(files); }, 3000);
  } else filesInMemory(files);
}, true);

// keyboard
addEventListener('keydown', e => {
  if (e.target.closest('input,textarea,select')) return;
  if (e.ctrlKey && e.key.toLowerCase() === 'o') { e.preventDefault(); importFiles(); return; }
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  const k = e.key.toLowerCase();
  if (k === ' ') { e.preventDefault(); togglePlay(master || A); }
  else if (k === 't') startTransition();
  else if (k === 'm') toggleAutoMix();
  else if (k === 'b') $('#best').click();
  else if (k === 'v') $('#visu-mode').click();
  else if (k === 'f') toggleStage();
  else if (k === 'p') $('#stage-lyrics-button').click();
  else if (k === 'r') toggleRecording();
  else if (k === 'escape' && document.body.classList.contains('stage-mode')) toggleStage();
  else if (/^[0-9]$/.test(k)) { const x = TRANSITIONS[(+k + 9) % 10]; if (x) chooseTransition(x.id); }
});

// =================================================================== start
(async function start() {
  if (!MODES.includes(cfg.visualizer)) cfg.visualizer = 'spectrum';
  if (!TRANS[cfg.transition]) cfg.transition = 'bass_swap';
  if (!BEAT_CHOICES.includes(cfg.beats)) cfg.beats = TRANS[cfg.transition].beats;
  try {
    const lib = await api('library');
    for (const p of lib.tracks) tracks.set(p.id, p);
    order = (lib.order || []).filter(id => tracks.has(id));
    for (const p of lib.tracks) if (!order.includes(p.id)) order.push(p.id);
  } catch (e) { toast(t('toast.library_unreadable'), { error: true }); }
  retranslate();
  for (const id of order) {
    const p = tracks.get(id);
    if (p && p.analysis && p.analysis.v !== 2) p.analysis = null;   // older analysis format: redo it
    queueAnalysis(p);
  }
  const first = order.find(id => ready(tracks.get(id)));
  if (first) load(A, first, { manual: true });
  poll();
  if (document.fonts) document.fonts.load('40px "Jacquard 24"');
  requestAnimationFrame(frame);
})();
