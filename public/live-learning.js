// A local few-shot phrase matcher. Only learn() accepts a user-confirmed label.
// The caller controls opt-in for both learning and making personal suggestions.
const VERSION = 1;
const STEPS = 12;
const COLS = 6;
const ROWS = 4;
const CELLS = COLS * ROWS;
const SCALE = 28;
const LIMIT = 48;
const CALIBRATION_LIMIT = 64;
const PER_PHRASE = 8;
const NEIGHBOUR_LIMIT = 0.68;
const MATCH_LIMIT = 0.55;
const REQUIRED_MARGIN = 0.14;

function samplingGrid(side) {
  // Four-by-four samples in each cell of the central, aligned mouth region.
  const positions = [];
  for (let row = 0; row < ROWS; row++) {
    for (let col = 0; col < COLS; col++) {
      for (let y = 0; y < 4; y++) {
        for (let x = 0; x < 4; x++) {
          const px = Math.floor(side * (0.075 + 0.85 * (col + (x + 0.5) / 4) / COLS));
          const py = Math.floor(side * (0.16 + 0.68 * (row + (y + 0.5) / 4) / ROWS));
          positions.push(py * side + px);
        }
      }
    }
  }
  return positions;
}

function frameDescriptors(pixels, count, side) {
  const grid = samplingGrid(side);
  const frames = new Float32Array(count * CELLS);
  for (let t = 0; t < count; t++) {
    let total = 0;
    let squares = 0;
    for (let i = 0; i < CELLS; i++) {
      let value = 0;
      for (let k = i * 16; k < (i + 1) * 16; k++) {
        value += pixels[t * side * side + grid[k]];
      }
      value /= 16;
      if (!Number.isFinite(value)) return null;
      frames[t * CELLS + i] = value;
      total += value;
      squares += value * value;
    }
    const mean = total / CELLS;
    const contrast = Math.sqrt(Math.max(0, squares / CELLS - mean * mean));
    for (let i = 0; i < CELLS; i++) {
      const index = t * CELLS + i;
      frames[index] = contrast > 1e-6 ? (frames[index] - mean) / contrast : 0;
    }
  }
  return frames;
}

function activeInterval(frames, count) {
  const changes = [];
  let peak = 0;
  let jitter = 0;
  for (let t = 0; t < count; t++) {
    let change = 0;
    let step = 0;
    const left = Math.max(0, t - 2) * CELLS;
    const right = Math.min(count - 1, t + 2) * CELLS;
    for (let i = 0; i < CELLS; i++) {
      change += (frames[right + i] - frames[left + i]) ** 2;
      if (t > 0) step += (frames[t * CELLS + i] - frames[(t - 1) * CELLS + i]) ** 2;
    }
    const rms = Math.sqrt(change / CELLS);
    changes.push(rms);
    peak = Math.max(peak, rms);
    jitter += step;
  }
  const threshold = Math.max(0.055, 0.14 * peak);
  const first = changes.findIndex(value => value >= threshold);
  if (first < 0) return null;
  let last = count - 1;
  while (changes[last] < threshold) last--;
  const start = Math.max(0, first - 2);
  const end = Math.min(count, last + 3);
  if (end - start < 8) return null;
  return {start, end, jitter: Math.sqrt(jitter / ((count - 1) * CELLS))};
}

/** Contiguous grayscale mouth crops at 25 fps. An affine change of pixel units is OK. */
export function signatureFromPixels(pixels, count, side = 88) {
  if (!Number.isInteger(count) || count < 8 || count > 1000 ||
      !Number.isInteger(side) || side < 12 || side > 256 ||
      !pixels || typeof pixels.length !== 'number' || pixels.length < count * side * side) return null;
  const frames = frameDescriptors(pixels, count, side);
  if (!frames) return null;
  const active = activeInterval(frames, count);
  if (!active) return null;
  const span = active.end - active.start;
  const vector = new Float32Array(STEPS * CELLS);
  const baseline = new Float32Array(CELLS);
  for (let s = 0; s < STEPS; s++) {
    const left = active.start + span * s / STEPS;
    const right = active.start + span * (s + 1) / STEPS;
    for (let t = Math.floor(left); t < Math.ceil(right); t++) {
      const weight = (Math.min(right, t + 1) - Math.max(left, t)) / (right - left);
      for (let i = 0; i < CELLS; i++) vector[s * CELLS + i] += frames[t * CELLS + i] * weight;
    }
    for (let i = 0; i < CELLS; i++) baseline[i] += vector[s * CELLS + i] / STEPS;
  }
  let energy = 0;
  for (let i = 0; i < vector.length; i++) {
    vector[i] -= baseline[i % CELLS];
    energy += vector[i] ** 2;
  }
  const strength = Math.sqrt(energy / vector.length);
  // Suppress still mouths and signals dominated by uncorrelated frame noise.
  if (strength < 0.065 || strength < active.jitter * 0.67) return null;
  return {
    version: VERSION, span, strength: Math.round(strength * 1000),
    features: Array.from(vector, value => Math.max(-126, Math.min(126, Math.round(value * SCALE / strength))))
  };
}

export function validSignature(s) {
  return !!s && s.version === VERSION && Number.isInteger(s.span) && s.span >= 8 && s.span <= 1000 &&
    Number.isInteger(s.strength) && s.strength >= 65 && s.strength <= 2000 &&
    Array.isArray(s.features) && s.features.length === STEPS * CELLS &&
    s.features.every(n => Number.isInteger(n) && Math.abs(n) <= 126) &&
    s.features.some(n => Math.abs(n) >= 10);
}

// A narrow dynamic time warp tolerates small differences in pace between takes.
function visualDistance(a, b) {
  const width = STEPS + 1;
  const costs = new Float64Array(width * width).fill(Infinity);
  const lengths = new Uint8Array(width * width);
  costs[0] = 0;
  for (let ai = 1; ai <= STEPS; ai++) {
    for (let bi = Math.max(1, ai - 2); bi <= Math.min(STEPS, ai + 2); bi++) {
      let difference = 0;
      for (let k = 0; k < CELLS; k++) {
        const delta = a.features[(ai - 1) * CELLS + k] - b.features[(bi - 1) * CELLS + k];
        difference += delta * delta;
      }
      const at = ai * width + bi;
      let previous = at - width - 1;
      let prior = costs[previous];
      for (const alternate of [at - 1, at - width]) {
        if (costs[alternate] + 0.045 < prior) {
          previous = alternate;
          prior = costs[alternate] + 0.045;
        }
      }
      costs[at] = prior + difference / (CELLS * SCALE * SCALE);
      lengths[at] = lengths[previous] + 1;
    }
  }
  const last = costs.length - 1;
  return Math.sqrt(costs[last] / lengths[last]) +
    0.14 * Math.abs(Math.log(a.span / b.span)) +
    0.055 * Math.abs(Math.log(a.strength / b.strength));
}

function cleanText(text) {
  return typeof text === 'string' ? text.normalize('NFKC').trim().replace(/\s+/g, ' ') : '';
}

function words(text) {
  return cleanText(text).toLowerCase().replace(/[’']/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function cleanId(id) {
  if (typeof id !== 'string' && !(typeof id === 'number' && Number.isFinite(id))) return '';
  const value = String(id).trim();
  return value.length <= 128 ? value : '';
}

function identical(a, b) {
  return a.span === b.span && a.strength === b.strength && a.features.every((n, i) => n === b.features[i]);
}

function browserStorage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

/** State is scoped to one speaker. Supply a profile-specific key for a shared device. */
export function createPersonalizer({storage = browserStorage(), key = 'silent-speech.personal.v1'} = {}) {
  let samples = [];
  let calibration = [];
  let persistent = !!storage;

  // Seed examples live in the account store. Only corrections from this
  // browser are serialized locally. Identical captures count as one vote.
  function trainingSet(){
    return calibration.concat(samples.filter(s=>!calibration.some(c=>
      c.id===s.id || identical(c.signature,s.signature))));
  }
  function save() {
    if (!storage) return;
    try {
      if (!samples.length && typeof storage.removeItem === 'function') storage.removeItem(key);
      else storage.setItem(key, JSON.stringify({version: VERSION, samples}));
      persistent = true;
    } catch { persistent = false; }
  }

  function add(id, signature, confirmedText, fromStorage=false) {
    id = cleanId(id);
    const text = cleanText(confirmedText);
    const label = words(text);
    if (!id || !label || text.length > 280 || !validSignature(signature)) return false;
    // Replaying the same capture under another ID cannot supply a second vote.
    if ((!fromStorage && calibration.some(other=>other.id===id || identical(other.signature,signature))) ||
        samples.some(other => other.id !== id && identical(other.signature, signature))) return false;
    samples = samples.filter(other => other.id !== id);
    const previous = samples.filter(other => words(other.text) === label);
    if (previous.length >= PER_PHRASE) samples = samples.filter(other => other !== previous[0]);
    samples.push({id, text, signature: {
      version: VERSION, span: signature.span, strength: signature.strength, features: signature.features.slice()
    }});
    if (samples.length > LIMIT) samples.shift();
    return true;
  }

  function reload(){
    if(!storage || !persistent)return;
    try {
      const raw = storage.getItem(key);
      const saved=typeof raw==="string" && raw.length<=200000 ? JSON.parse(raw) : null;
      samples=[];
      if (saved?.version === VERSION && Array.isArray(saved.samples)) {
        for (const s of saved.samples.slice(-LIMIT)) if (s) add(s.id,s.signature,s.text,true);
      }
    } catch { persistent = false; }
  }
  reload();

  function suggest(signature, rawText = '') {
    const training=trainingSet();
    if (training.length < 2 || !validSignature(signature)) return null;
    const labels = new Map();
    for (const sample of training) {
      const label = words(sample.text);
      if (!labels.has(label)) labels.set(label, []);
      labels.get(label).push({distance: visualDistance(signature, sample.signature), text: sample.text});
    }
    const candidates = [];
    for (const [label, matches] of labels) {
      matches.sort((a, b) => a.distance - b.distance);
      const support = matches.filter(m => m.distance <= NEIGHBOUR_LIMIT).length;
      if (support < 2) continue;
      const distance = (matches[0].distance + matches[1].distance) / 2;
      if (distance <= MATCH_LIMIT) candidates.push({label, text: matches[0].text, support, distance});
    }
    candidates.sort((a, b) => a.distance - b.distance);
    const best = candidates[0];
    if (!best) return null;
    // A single contradictory label is enough to block a visually ambiguous suggestion.
    let competitor = Infinity;
    for (const [label, matches] of labels) if (label !== best.label) competitor = Math.min(competitor, matches[0].distance);
    const margin = Number.isFinite(competitor) ? competitor - best.distance : null;
    if (margin !== null && margin < REQUIRED_MARGIN) return null;
    return {
      text: best.text, support: best.support, distance: best.distance, margin,
      source: 'personal', agreesWithModel: words(rawText) === best.label
    };
  }

  return {
    suggest,reload,
    setCalibration(examples){
      const accepted=[];
      // Account calibration includes all guided readings plus personal phrase examples.
      for(const sample of examples.slice(0,CALIBRATION_LIMIT)){
        const id=cleanId(sample?.id),text=cleanText(sample?.text),signature=sample?.signature;
        if(!id || !words(text) || text.length>280 || !validSignature(signature))continue;
        if(accepted.some(other=>other.id===id || identical(other.signature,signature)))continue;
        accepted.push({id,text,signature:{...signature,features:signature.features.slice()},source:"calibration"});
      }
      calibration=accepted;
    },
    learn(id, signature, confirmedText) {
      reload();
      if (!add(id, signature, confirmedText)) return false;
      save();
      return true;
    },
    remove(id) {
      reload();
      const target = cleanId(id);
      const kept = samples.filter(sample => sample.id !== target);
      if (kept.length === samples.length) return false;
      samples = kept;
      save();
      return true;
    },
    clear() {
      samples = [];
      save();
    },
    stats() {
      const training=trainingSet();
      return {samples:training.length,phrases:new Set(training.map(s=>words(s.text))).size,persistent};
    },
    examples() { return trainingSet().reverse().map(({id,text,source})=>({id,text,source:source||"local"})); }
  };
}
