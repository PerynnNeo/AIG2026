// Resemble AI's four-session English Chatterbox export. Only the runtime and model files are fetched.
const LIBRARY = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2';
const MODEL = 'onnx-community/chatterbox-ONNX';
const REVISION = '11357a485fd176e68dc6ff3818e10c4118ed5bf2';
const RATE = 24000;
let runtime;
let session;
let speaker;
let useCpu = false;

// Detect leading silence before taking up to 10 seconds from the selected reference.
export function prepareReference(samples, rate) {
  const frameSize = Math.max(1, Math.round(rate / 50));
  const levels = [];
  let peakLevel = 0;
  for (let i = 0; i < samples.length; i += frameSize) {
    const end = Math.min(i + frameSize, samples.length);
    let sum = 0;
    for (let j = i; j < end; j++) sum += samples[j] * samples[j];
    const level = Math.sqrt(sum / (end - i));
    if (!Number.isFinite(level)) throw new Error('The voice recording contains unreadable audio. Choose another clip.');
    levels.push(level);
    peakLevel = Math.max(peakLevel, level);
  }
  const threshold = Math.max(0.001, peakLevel * 0.04);
  const first = levels.findIndex(level => level > threshold);
  if (first < 0 || levels.filter(level => level > threshold).length < 20) {
    throw new Error('The selected clip is silent or too quiet. Choose 5–10 seconds of clear speech from one person.');
  }
  const start = Math.max(0, (first - 5) * frameSize);
  const source = samples.subarray(start, Math.min(samples.length, start + Math.round(10 * rate)));
  if (rate === RATE) return source.slice();
  const ratio = rate / RATE;
  const result = new Float32Array(Math.floor(source.length / ratio));
  for (let i = 0; i < result.length; i++) {
    const from = i * ratio;
    const j = Math.floor(from);
    if (ratio < 1) {
      const adjacent = source[Math.min(j + 1, source.length - 1)];
      result[i] = source[j] + (adjacent - source[j]) * (from - j);
    } else {
      // Average each covered source interval when downsampling.
      const to = Math.min(source.length, (i + 1) * ratio);
      let weighted = 0;
      for (let k = j; k < to; k++) weighted += source[k] * (Math.min(k + 1, to) - Math.max(k, from));
      result[i] = weighted / (to - from);
    }
  }
  return result;
}

// The autoregressive decoder has a per-call token budget. Preserve every word across calls.
export function speechChunks(text) {
  const result = [];
  let words = [];
  let length = 0;
  for (const word of text.trim().split(/\s+/u)) {
    if (words.length && (words.length >= 12 || length + word.length > 84 || /[.!?;][)"'”’]*$/u.test(words.at(-1)))) {
      result.push(words.join(' '));
      words = [];
      length = 0;
    }
    words.push(word);
    length += word.length + 1;
  }
  if (words.length) result.push(words.join(' '));
  return result;
}

function sameAudio(left, right) {
  if (!left || left.length !== right.length) return false;
  return left.every((sample, index) => sample === right[index]);
}

function release(tensors) {
  for (const tensor of new Set(Object.values(tensors || {}))) tensor?.dispose?.();
}

function progressReporter(report) {
  let previous = 0;
  return event => {
    if (event.status !== 'progress' && event.status !== 'progress_total') return;
    const now = Date.now();
    if (now - previous < 350 || !Number.isFinite(event.loaded)) return;
    previous = now;
    const mb = Math.round(event.loaded / 1e6);
    const total = event.total > 0 ? ` of ${Math.round(event.total / 1e6)} MB` : ' MB';
    const title = event.status === 'progress_total' ? 'Voice model' : (event.file || 'Voice model file').split('/').at(-1);
    report(`Loading ${title} · ${mb}${total}`);
  };
}

async function loadModel(report) {
  if (session) return session;
  if (!runtime) {
    report('Starting the local voice engine…');
    try { runtime = await import(LIBRARY); }
    catch { throw new Error('The voice runtime could not download. Allow cdn.jsdelivr.net and retry in a current desktop browser over HTTPS.'); }
    runtime.env.allowLocalModels = false;
    const wasm = runtime.env.backends.onnx?.wasm;
    if (wasm && !globalThis.crossOriginIsolated) wasm.numThreads = 1;
  }
  let adapter;
  if (!useCpu) {
    try { adapter = await globalThis.navigator?.gpu?.requestAdapter(); } catch { /* WASM also runs locally. */ }
  }
  const device = adapter ? 'webgpu' : 'wasm';
  // The repo provides float16 KV caches for q4f16 and float32 KV caches for q4.
  const quantization = adapter?.features?.has('shader-f16') ? 'q4f16' : 'q4';
  const options = { revision: REVISION, progress_callback: progressReporter(report) };
  report(`Loading the personal-voice model for ${device === 'webgpu' ? 'GPU' : 'CPU'}. The first download is about 1.5 GB.`);
  try {
    const processor = await runtime.AutoProcessor.from_pretrained(MODEL, options);
    const model = await runtime.ChatterboxModel.from_pretrained(MODEL, {
      ...options, device,
      dtype: { embed_tokens: 'fp32', speech_encoder: 'fp32', language_model: quantization, conditional_decoder: 'fp32' },
    });
    session = { device, processor, model };
    return session;
  } catch (error) {
    if (device === 'webgpu' && isDeviceError(error)) {
      useCpu = true;
      report('GPU initialization failed. Trying local CPU inference…');
      return loadModel(report);
    }
    if (/network error|networkerror|failed to fetch|connection reset/i.test(String(error?.message || error))) {
      throw new Error('The voice model download was interrupted. Check your connection, then retry in this browser to reuse completed model files. The largest file is about 591 MB. You can continue with captions or a device voice.');
    }
    throw new Error(`The voice model could not load. Allow Hugging Face model downloads and jsDelivr, use a desktop browser with sufficient memory, and retry. ${error.message || error}`);
  }
}

function isDeviceError(error) {
  return /webgpu|\bgpu\b|shader|out of memory|memory access|device (lost|limit)|no available backend|create.*session/i.test(String(error?.message || error));
}

async function encodeReference(model, reference, report) {
  if (sameAudio(speaker?.reference, reference)) return speaker.tensors;
  release(speaker?.tensors);
  speaker = undefined;
  report('Encoding the reference voice on this device…');
  const input = new runtime.Tensor('float32', reference, [1, reference.length]);
  try {
    const tensors = await model.encode_speech(input);
    speaker = { reference, tensors };
    return tensors;
  } finally { input.dispose(); }
}

async function generate(text, reference, report) {
  const { model, processor } = await loadModel(report);
  const conditioning = await encodeReference(model, reference, report);
  const chunks = speechChunks(text);
  const audio = [];
  let length = 0;
  for (let i = 0; i < chunks.length; i++) {
    report(`Synthesizing in your reference voice · ${i + 1} of ${chunks.length}`);
    const inputs = await processor(chunks[i]);
    let waveform;
    try {
      waveform = await model.generate({ ...inputs, ...conditioning, exaggeration: 0.5, max_new_tokens: 256 });
      const samples = new Float32Array(waveform.data);
      if (!samples.length || !samples.every(Number.isFinite) || !samples.some(value => Math.abs(value) > 0.00001)) {
        throw new Error('The voice model produced an empty or silent result. Try a shorter sentence or a clearer voice clip.');
      }
      audio.push(samples);
      length += samples.length;
    } finally { waveform?.dispose(); release(inputs); }
  }
  if (audio.length === 1) return audio[0];
  const gap = Math.round(0.12 * RATE);
  const combined = new Float32Array(length + gap * (audio.length - 1));
  let offset = 0;
  for (const part of audio) { combined.set(part, offset); offset += part.length + gap; }
  return combined;
}

async function handle({ id, text, reference, rate }) {
  const report = message => self.postMessage({ type: 'status', id, message });
  try {
    const prepared = prepareReference(reference, rate);
    let samples;
    try { samples = await generate(text, prepared, report); }
    catch (error) {
      if (session?.device !== 'webgpu' || !isDeviceError(error)) throw error;
      report('The GPU could not complete this sentence. Retrying on the local CPU…');
      release(speaker?.tensors);
      speaker = undefined;
      try { await session.model.dispose(); } catch { /* A lost device may already be released. */ }
      session = undefined;
      useCpu = true;
      samples = await generate(text, prepared, report);
    }
    self.postMessage({ id, type: 'audio', samples, sampleRate: RATE }, [samples.buffer]);
  } catch (error) { self.postMessage({ id, type: 'error', message: error?.message || String(error) }); }
}

// Serial execution keeps voice replacement and model initialization consistent when callers overlap.
if (typeof self !== 'undefined' && typeof document === 'undefined') {
  let queue = Promise.resolve();
  self.onmessage = ({ data }) => { queue = queue.then(() => handle(data)); };
}
