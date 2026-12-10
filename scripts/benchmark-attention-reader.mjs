// node scripts/benchmark-attention-reader.mjs <manifest.json> [--laptop-20fps] [--output report.json]
// Requires the local native reader and attention model installed in .rentak/native.
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {cpus, tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {createRentakServer} from '../server.mjs';
import {createNativeReader} from '../server/native-reader.mjs';
import {openNativeReader} from '../public/native-reader.js';
import {decodeVisualWindow} from '../public/visual-decode.js';
import {readConversationCorpus} from '../public/conversation-corpus.js';
import {finalCaptionDisposition} from '../public/live-final-review.js';
import {sampledCrops} from '../public/live-mouth.js';
import {FPS, SIDE} from '../public/sentence-signal.js';

const project = fileURLToPath(new URL('../', import.meta.url));
const nativeDirectory = path.join(project, '.rentak', 'native');
const modes = ['baseline', 'attention'];
const round = value => Math.round(value * 100) / 100;

function atLaptopFrameRate(pixels, frames) {
  const captured = [];
  const area = SIDE * SIDE;
  // Simulate ideal capture times on 25 fps footage, preferring the earlier source on ties.
  for (let k = 0; k * FPS <= (frames - 1) * 20; k++) {
    const nearest = Math.ceil(k * FPS / 20 - 0.5);
    captured.push({t: k / 20, cut: pixels.subarray(nearest * area, (nearest + 1) * area)});
  }
  return sampledCrops(captured);
}

// Keep this word normalization identical to score_visual_decoder.mjs.
function words(text) {
  return text.normalize('NFKC').toLowerCase().replace(/[’‘]/g, "'")
    .replace(/[^a-z0-9'\s]/g, ' ').trim().split(/\s+/).filter(Boolean);
}

function wordErrors(reference, actual) {
  let prior = Array.from({length: actual.length + 1}, (_, i) => i);
  for (const [i, word] of reference.entries()) {
    const row = [i + 1];
    for (const [j, other] of actual.entries())
      row.push(Math.min(prior[j + 1] + 1, row[j] + 1, prior[j] + Number(word !== other)));
    prior = row;
  }
  return prior.at(-1);
}

function percentiles(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const quantile = q => round(sorted[Math.ceil(sorted.length * q) - 1]);
  return {p50: quantile(0.5), p95: quantile(0.95)};
}

async function prepare(origin) {
  const registered = await fetch(origin + '/api/account/register', {
    method: 'POST', headers: {Origin: origin, 'Content-Type': 'application/json'},
    body: JSON.stringify({username: 'Benchmark', password: randomBytes(24).toString('hex')})
  });
  if (!registered.ok) throw Error('Benchmark account registration returned HTTP ' + registered.status);
  const {account} = await registered.json();
  const cookie = registered.headers.getSetCookie()[0].split(';', 1)[0];
  const request = (url, options) => fetch(new URL(url, origin), {...options, headers: {
    ...options.headers, Origin: origin, Cookie: cookie, 'X-Rentak-Account': account.id
  }});
  const reader = await openNativeReader(() => {}, {location: new URL(origin), request});
  if (!reader?.runtimeInfo?.attention)
    throw Error('Prepare the native reader and its attention decoder before benchmarking.');
  return reader;
}

async function decode(mode, reader, corpus, pixels, frames) {
  const start = performance.now();
  try {
    // Omitting the sequence ID disables previous-window feature reuse for both modes.
    const result = await reader.infer(pixels, frames, null, mode === 'attention');
    if (mode === 'attention' && !result.reading) throw Error('Server did not return an attention reading.');
    const reading = result.reading ?? await decodeVisualWindow(result.data, result.dims, reader.tokens, {rerank: true, corpus});
    const text = reading.continuousCandidate?.text ??
      finalCaptionDisposition({...reading, selectionReview: reading.selection.needsReview}).text;
    return {text, totalMs: performance.now() - start, modelMs: result.timing.modelMs};
  } catch (error) {
    return {text: '', totalMs: performance.now() - start, error: error.message};
  }
}

function summarize(rows) {
  const referenceWords = rows.reduce((sum, row) => sum + row.referenceWords, 0);
  const totals = {};
  for (const mode of modes) {
    const results = rows.map(row => row[mode]);
    const succeeded = results.filter(result => !result.error);
    const failures = results.filter(result => result.error);
    const errors = results.reduce((sum, result) => sum + result.errors, 0);
    totals[mode] = {wordErrors: errors, werPct: round(100 * errors / referenceWords),
      exactClips: succeeded.filter(result => result.errors === 0).length, failedClips: failures.length,
      totalMs: percentiles(succeeded.map(r => r.totalMs)), modelMs: percentiles(succeeded.map(r => r.modelMs)),
      failureMs: percentiles(failures.map(r => r.totalMs))};
  }
  const paired = rows.filter(row => !row.baseline.error && !row.attention.error);
  return {clips: rows.length, referenceWords, ...totals,
    paired: {clips: paired.length, sameWording: paired.filter(r => r.baseline.text === r.attention.text).length,
      fewerErrors: paired.filter(r => r.attention.errors < r.baseline.errors).length,
      sameErrors: paired.filter(r => r.attention.errors === r.baseline.errors).length,
      moreErrors: paired.filter(r => r.attention.errors > r.baseline.errors).length,
      attentionMinusBaselineMs: percentiles(paired.map(r => r.attention.totalMs - r.baseline.totalMs))}};
}

const {positionals, values} = parseArgs({allowPositionals: true, options: {
  output: {type: 'string'}, 'laptop-20fps': {type: 'boolean'}, help: {type: 'boolean', short: 'h'}
}});
if (values.help || positionals.length !== 1) {
  console.log('Usage: node scripts/benchmark-attention-reader.mjs <manifest.json> [--laptop-20fps] [--output report.json]');
  process.exit(values.help ? 0 : 1);
}
const manifestPath = path.resolve(positionals[0]);
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
if (!manifest.clips?.length || !manifest.clips.some(clip => words(clip.reference).length))
  throw Error('The manifest must contain clips with reference words.');
if (values['laptop-20fps'] && manifest.fps !== FPS) throw Error('Use an original 25 fps evaluation manifest.');
const corpus = readConversationCorpus(JSON.parse(await readFile(path.join(project, 'public/models/conversation-tm1-v1.json'), 'utf8')));
const stateDir = await mkdtemp(path.join(tmpdir(), 'rentak-attention-benchmark-'));
const app = createRentakServer({stateDir, nativeReader: createNativeReader({project, directory: nativeDirectory})});
try {
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const reader = await prepare('http://127.0.0.1:' + app.address().port);
  const rows = [];
  for (const [index, clip] of manifest.clips.entries()) {
    const original = await readFile(path.join(path.dirname(manifestPath), clip.file));
    if (original.length !== clip.frames * SIDE * SIDE) throw Error('Incomplete mouth frames for clip ' + clip.id);
    const {pixels, count} = values['laptop-20fps'] ? atLaptopFrameRate(original, clip.frames) : {pixels:original, count:clip.frames};
    if (index === 0) for (const mode of modes) {
      const warm = await decode(mode, reader, corpus, pixels, count);
      if (warm.error) throw Error(mode + ' warmup failed: ' + warm.error);
    }
    const reference = words(clip.reference);
    const row = {id: clip.id, frames: count, referenceWords: reference.length};
    const order = index % 2 === 0 ? modes : ['attention', 'baseline'];
    for (const mode of order) {
      const result = await decode(mode, reader, corpus, pixels, count);
      row[mode] = {...result, errors: wordErrors(reference, words(result.text))};
    }
    rows.push(row);
  }
  const report = {dataset: manifest.dataset, revision: manifest.revision, selection: manifest.selection,
    sampling: values['laptop-20fps'] ? 'Simulated 20 fps capture, resampled by Live' : 'Original manifest frames',
    modality: manifest.modality, runtime: reader.runtimeInfo, node: process.version, cpu: cpus()[0]?.model,
    method: 'One warmup per mode, then one paired full-window read per clip with alternating order and no sequence ID. Total timing starts before the loopback request and ends after the final continuous candidate is available. Failed reads score as empty captions. Capture, partial drafts, segmentation, TTS and remote playback are outside this measurement.',
    ...summarize(rows)};
  if (values.output) await writeFile(values.output, JSON.stringify({...report, rows}, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
  if (report.baseline.failedClips || report.attention.failedClips) process.exitCode = 1;
} finally {
  const closed = once(app, 'close');
  app.close();
  app.closeAllConnections();
  await closed;
  await rm(stateDir, {recursive: true, force: true});
}
