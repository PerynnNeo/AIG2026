// Offline, single-speaker templates for four recorded surface-EMG channels.
export const protocol = 'rentak-emg-csv-v1';
export const negative = '__negative__';
const bins = 12, baselineMs = 300, frameMs = 50;
const quantile = (a, q) => [...a].sort((x, y) => x - y)[Math.floor((a.length - 1) * q)];
const median = a => quantile(a, 0.5);
const reject = reason => ({ ok: false, reason });

export function parseTake(text) {
  const lines = text.replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  if (lines.length < 2 || lines.length > 64001) throw Error('Provide one take with up to 64,000 samples.');
  const cells = s => s.split(',').map(v => v.trim());
  if (cells(lines.shift()).join(',') !== 'timestamp_ms,ch1,ch2,ch3,ch4') throw Error('Expected CSV header timestamp_ms,ch1,ch2,ch3,ch4.');
  let previous = -Infinity;
  return lines.map((s, i) => {
    const values = cells(s);
    if (values.length !== 5 || values.some(v => !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(v))) throw Error('Row ' + (i + 2) + ' needs five numeric values.');
    const row = values.map(Number);
    if (!row.every(Number.isFinite) || row[0] <= previous) throw Error('Timestamps must increase and all samples must be finite at row ' + (i + 2) + '.');
    previous = row[0];
    return row;
  });
}

export async function takeId(rows) {
  // Ignore the filename and absolute clock origin when detecting a reused recording.
  const samples = new Float64Array(rows.length * 5);
  rows.forEach((r, i) => samples.set([r[0] - rows[0][0], ...r.slice(1)], i * 5));
  const hash = await crypto.subtle.digest('SHA-256', samples.buffer);
  return [...new Uint8Array(hash)].map(x => x.toString(16).padStart(2, '0')).join('');
}

export function describeTake(rows) {
  const start = rows[0][0], durationMs = rows.at(-1)[0] - start;
  if (durationMs < 700 || durationMs > 10000) return reject('duration outside 0.7–10 seconds');
  const gaps = rows.slice(1).map((r, i) => r[0] - rows[i][0]);
  const step = median(gaps);
  if (step > 10) return reject('sample rate below 100 Hz');
  if (gaps.some(g => g > Math.max(4 * step, 20))) return reject('timestamp dropout');
  const rest = rows.filter(r => r[0] - start < baselineMs);
  if (rest.length < 24) return reject('insufficient quiet baseline');
  const centers = [], noise = [];
  for (let c = 1; c <= 4; c++) {
    if (rows.every(r => r[c] === rows[0][c])) return reject('flat channel');
    const center = median(rest.map(r => r[c]));
    centers.push(center);
    noise.push(1.4826 * median(rest.map(r => Math.abs(r[c] - center))));
  }
  const floor = Math.max(median(noise) * 0.25, 1e-12);
  const n = Math.floor((durationMs - baselineMs) / frameMs);
  const windows = Array.from({ length: n }, () => [[], [], [], []]);
  for (const row of rows) {
    const i = Math.floor((row[0] - start - baselineMs) / frameMs);
    if (i < 0 || i >= n) continue;
    for (let c = 0; c < 4; c++) windows[i][c].push((row[c + 1] - centers[c]) / Math.max(noise[c], floor));
  }
  if (windows.some(w => w[0].length < Math.max(3, Math.floor(frameMs / step * 0.6)))) return reject('sparse window');
  const envelopes = windows.map(w => w.map(values => median(values.map(Math.abs))));
  const active = envelopes.map(v => Math.max(...v) >= 3.5);
  const first = active.indexOf(true), last = active.lastIndexOf(true);
  if (first < 0 || active.filter(Boolean).length < 3) return reject('rest or weak movement');
  // Two robust features per channel: rectified envelope and successive-sample difference.
  const shape = windows.slice(first, last + 1).map((w, i) => {
    const features = [];
    w.forEach((values, c) => {
      const changes = values.slice(1).map((v, j) => Math.abs(v - values[j]));
      features.push(Math.max(0, envelopes[i + first][c] - 0.67), Math.max(0, median(changes) - 0.95));
    });
    return features;
  });
  const scale = Math.max(1, quantile(shape.flat(), 0.95));
  const template = Array.from({ length: bins }, (_, i) => {
    const pos = i * (shape.length - 1) / (bins - 1), left = Math.floor(pos);
    return shape[left].map((v, k) => {
      const next = shape[Math.min(shape.length - 1, left + 1)][k];
      return Math.min(1.5, (v + (next - v) * (pos - left)) / scale);
    });
  });
  return { ok: true, template, durationMs, rateHz: Math.round(1000 / step) };
}

function distance(a, b) {
  // Banded dynamic time warping allows modest differences in gesture timing.
  let prev = Array(b.length + 1).fill(Infinity);
  prev[0] = 0;
  for (let i = 1; i <= a.length; i++) {
    const cur = Array(b.length + 1).fill(Infinity);
    for (let j = Math.max(1, i - 2); j <= Math.min(b.length, i + 2); j++) {
      const delta = a[i - 1].reduce((s, v, k) => s + Math.abs(v - b[j - 1][k]), 0) / a[i - 1].length;
      cur[j] = delta + Math.min(prev[j - 1], prev[j] + 0.015, cur[j - 1] + 0.015);
    }
    prev = cur;
  }
  return prev[b.length] / Math.max(a.length, b.length);
}

export function freezeEnrollment(takes) {
  if (new Set(takes.map(t => t.id)).size !== takes.length) throw Error('Each enrolment recording must be distinct.');
  const groups = new Map();
  for (const take of takes) {
    if (!groups.has(take.cue)) groups.set(take.cue, []);
    groups.get(take.cue).push(take.descriptor.template);
  }
  if (groups.size < 2 || [...groups.values()].some(g => g.length < 3)) throw Error('Enrol at least two cues with three distinct usable recordings each.');
  const templates = [...groups].map(([cue, shapes]) => {
    const within = shapes.map((s, i) => Math.min(...shapes.filter((_, j) => i !== j).map(t => distance(s, t))));
    return { cue, shapes, cutoff: Math.max(0.08, Math.min(0.22, 2.25 * median(within) + 0.025)) };
  });
  return { templates, sessions: [...new Set(takes.map(t => t.session))], enrolled: takes.map(t => t.id) };
}

export function classify(model, descriptor) {
  if (!descriptor.ok) return { accepted: false, reason: descriptor.reason, cue: null };
  const scores = model.templates.map(({ cue, shapes, cutoff }) => {
    const best = shapes.map(s => distance(s, descriptor.template)).sort((a, b) => a - b);
    return { cue, score: (best[0] + best[1]) / 2, cutoff };
  }).sort((a, b) => a.score - b.score);
  const [winner, next] = scores;
  const result = { scores, cue: null, accepted: false };
  if (winner.score > winner.cutoff) return { ...result, reason: 'outside enrolled distance' };
  if (next.score - winner.score < Math.max(0.025, 0.2 * next.score)) return { ...result, reason: 'ambiguous cues' };
  return { scores, cue: winner.cue, accepted: true, reason: 'match' };
}

export function assertHeldOut(model, take, trials) {
  if (model.enrolled.includes(take.id) || trials.some(t => t.id === take.id)) throw Error('This recording was already used. Choose a fresh take.');
  if (model.sessions.includes(take.session)) throw Error('Use a held-out session distinct from every enrolment session.');
}

export function summarize(trials) {
  const groups = new Map();
  for (const t of trials) {
    const key = JSON.stringify([t.provenance, t.source, t.session, t.fit, t.condition]);
    if (!groups.has(key)) groups.set(key, { provenance: t.provenance, source: t.source, session: t.session, fit: t.fit, condition: t.condition,
      known: 0, correct: 0, missed: 0, wrongCue: 0, negatives: 0, falseAccepts: 0, correctRejects: 0 });
    const g = groups.get(key);
    if (t.expected === negative) {
      g.negatives++;
      if (t.result.accepted) g.falseAccepts++; else g.correctRejects++;
    } else {
      g.known++;
      if (!t.result.accepted) g.missed++;
      else if (t.expected === t.result.cue) g.correct++; else g.wrongCue++;
    }
  }
  return [...groups.values()];
}
