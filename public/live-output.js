import { createVoiceEngine } from './voice-model.js';

import { createAudienceLink } from './audience-link.js';
import { requestCloudAudio } from './cloud-audio.js';
import { prepareReference } from './voice-worker.js';
import { monoWave } from './pcm-wave.js';
import { estimateOutputMs } from './audio-clock.js';

const DEFAULT_OUTPUT = { id: '', label: 'System default output', isVirtual: false };
const SAMPLE_TEXT = 'This is my personal voice.';
const QUEUE_LIMIT = 8;
const CACHE_ENTRIES = 8;
const CACHE_BYTES = 8 * 1024 * 1024;
const virtualDevice = /blackhole|vb[- ]?audio|vb[- ]?cable|cable (input|output)|voice ?meeter|virtual (audio|cable|sink)|soundflower|loopback audio|snd[_ -]?aloop/i;
const clock = () => performance.now();
const aborted = () => new DOMException('Voice output was cancelled.', 'AbortError');
const audioConstructor = () => globalThis.AudioContext || globalThis.webkitAudioContext;

function outputInfo(device, index) {
  return { id: device.deviceId, label: device.label || `Audio output ${index}`, isVirtual: virtualDevice.test(device.label || '') };
}

function endTimestamp(value, now) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const at = value > 1e12 ? (value - (performance.timeOrigin || (Date.now() - now))) : value;
  return at >= 0 && at <= now ? at : null;
}

/** Queue confirmed captions for optional local, reference-conditioned playback. */
export function createLiveOutput({ onStatus, onState, onSpoken, onLatency, onError,
  onTiming = detail => window.dispatchEvent?.(new CustomEvent('rentak:timing',{detail})) } = {}) {
  const devices = globalThis.navigator?.mediaDevices;
  let closed = false, enabled = false, armed = false;
  let context, bus, bridge, element, source;
  let reference, engine, sample, playing, generating;
  let provider = 'local', cloudReady = false, cloudRevision, deviceVoice = '', utterance;
  let candidate, pendingCandidate;
  const installed = () => (globalThis.speechSynthesis?.getVoices() || []).filter(v => v.localService);
  const selectedDeviceVoice = () => installed().find(v => v.voiceURI === deviceVoice) || installed().find(v => v.lang.startsWith('en')) || installed()[0];
  const providerReady = () => provider === 'local' ? Boolean(reference) : provider === 'cloud' ? cloudReady : Boolean(selectedDeviceVoice());
  const audience = createAudienceLink(() => changed(), () => { stop(); notify(onStatus, 'Audience disconnected. Voice is off. Choose a route before restarting.'); });
  let referenceVersion = 0, activationVersion = 0, routeVersion = 0;
  let testId = 0, playbackAttempt = 0, pumpScheduled = false;
  let route = DEFAULT_OUTPUT;
  let routeWork = Promise.resolve();
  let known = new Map([['', DEFAULT_OUTPUT]]);
  const jobs = [];
  const spoken = new Map();
  const audioCache = new Map();
  let cacheBytes = 0;

  function notify(callback, event) {
    if (!callback) return;
    try { callback(event); } catch (error) { console.error('Live voice event handler failed', error); }
  }
  function ensureOpen() { if (closed) throw new Error('This live voice session is closed.'); }
  function timing(job, kind, atMs = clock(), extra = {}) {
    if (job.kind !== 'speech') return;
    notify(onTiming, {kind,atMs,playbackAttempt:job.attempt,jobId:job.meta.jobId ?? job.id,
      phraseId:job.meta.phraseId,revision:job.meta.revision,releaseKind:job.meta.releaseKind || 'final',
      provider:job.provider,route:job.route,...extra});
  }
  function canRoute() {
    const audio = audioConstructor()?.prototype;
    return Boolean(context?.setSinkId || audio?.setSinkId ||
      ((context?.createMediaStreamDestination || audio?.createMediaStreamDestination) && globalThis.HTMLMediaElement?.prototype?.setSinkId && globalThis.Audio));
  }
  function getState() {
    return { enabled, armed, provider, providerReady: providerReady(), cloudReady, deviceVoice,
      ...audience.state(), hasReference: Boolean(reference), referenceName: reference?.name || '',
      referenceSeconds: reference?.seconds || 0, outputId: route.id, outputLabel: route.label,
      canChooseOutput: canRoute(), canPromptOutput: canRoute() && typeof devices?.selectAudioOutput === 'function',
      queued: jobs.filter(job => job !== playing).length,
      pendingIds: jobs.filter(job => job.kind === 'speech' && job !== playing).map(job => job.id),
      generatingId: generating?.id ?? null, playingId: playing?.id ?? null, prepared: Boolean(sample),
      queueLimit: QUEUE_LIMIT, atCapacity: jobs.length >= QUEUE_LIMIT };
  }
  const changed = () => notify(onState, getState());

  function getAudio() {
    ensureOpen();
    if (context) return context;
    const Constructor = audioConstructor();
    if (!Constructor) throw new Error('This browser does not support Web Audio. Captions are available.');
    context = new Constructor();
    bus = context.createGain();
    if (!context.setSinkId && context.createMediaStreamDestination && globalThis.HTMLMediaElement?.prototype?.setSinkId && globalThis.Audio) {
      bridge = context.createMediaStreamDestination();
      element = new Audio();
      element.srcObject = bridge.stream;
      bus.connect(bridge);
    } else {
      bus.connect(context.destination);
    }
    context.onstatechange = () => {
      if (armed && context?.state !== 'running') {
        armed = false;
        stop();
        notify(onStatus, 'Playback paused. Activate audio before speaking again.');
      }
    };
    return context;
  }

  async function arm() {
    const ctx = getAudio();
    // Start both operations immediately while the button click still grants user activation.
    await Promise.all([ctx.resume(), element?.play()]);
    ensureOpen();
    if (ctx.state !== 'running') throw new Error('Playback is paused. Click Enable voice or Test output again.');
    armed = true;
    changed();
  }

  async function listOutputs() {
    ensureOpen();
    const available = new Map([['', DEFAULT_OUTPUT]]);
    if (canRoute() && devices?.enumerateDevices) {
      const listed = await devices.enumerateDevices();
      for (const device of listed) {
        if (device.kind !== 'audiooutput' || !device.deviceId || device.deviceId === 'default') continue;
        available.set(device.deviceId, outputInfo(device, available.size));
      }
    }
    ensureOpen();
    known = available;
    return [...known.values()].map(device => ({ ...device }));
  }

  function setRoute(selected, version) {
    // Applying sink changes one at a time keeps the latest choice effective on the device.
    const operation = routeWork.then(async () => {
      ensureOpen();
      if (version !== routeVersion) throw aborted();
      const audio = getAudio();
      try {
        if (audio.setSinkId) await audio.setSinkId(selected.id);
        else if (element?.setSinkId) await element.setSinkId(selected.id);
        else if (selected.id) throw new Error('This browser can use the system default output.');
      } catch (error) { throw new Error(`Could not switch audio output. Check that the device is available and allow speaker selection in this browser. ${error.message || ''}`.trim()); }
      ensureOpen();
      if (version !== routeVersion) throw aborted();
      route = selected;
      changed();
      return { ...route };
    });
    routeWork = operation.catch(() => {});
    return operation;
  }

  async function chooseOutput(id) {
    ensureOpen();
    const version = ++routeVersion;
    const selectedId = id === 'default' ? '' : id;
    if (!known.has(selectedId)) await listOutputs();
    const selected = known.get(selectedId);
    if (!selected) throw new Error('This output is not visible to the browser. Refresh the list or use the browser’s output picker.');
    return setRoute(selected, version);
  }
  async function requestOutput() {
    ensureOpen();
    if (!canRoute() || !devices?.selectAudioOutput) throw new Error('This browser has no output picker. Select a listed device or change the system default output.');
    const version = ++routeVersion;
    const device = await devices.selectAudioOutput();
    const selected = device.deviceId && device.deviceId !== 'default' ? outputInfo(device, known.size) : DEFAULT_OUTPUT;
    known.set(selected.id, selected);
    return setRoute(selected, version);
  }

  function dropEngine() { const previous = engine; engine = undefined; previous?.dispose(); }
  function dropCached(text) {
    const audio = audioCache.get(text);
    if (!audio) return;
    audioCache.delete(text); cacheBytes -= audio.samples.byteLength;
  }
  function cacheAudio(text, audio) {
    const bytes = audio.samples.byteLength;
    if (bytes > CACHE_BYTES) return;
    dropCached(text);
    while (audioCache.size >= CACHE_ENTRIES || cacheBytes + bytes > CACHE_BYTES) dropCached(audioCache.keys().next().value);
    audioCache.set(text, audio); cacheBytes += bytes;
  }
  function disconnectSource() {
    audience.cancel();
    if (utterance) {
      utterance.onstart = utterance.onend = utterance.onerror = null;
      utterance = undefined;
      globalThis.speechSynthesis?.cancel();
    }
    if (!source) return;
    const previous = source;
    source = undefined;
    previous.onended = null;
    try { previous.stop(); } catch { /* Already ended. */ }
    previous.disconnect();
  }
  function remove(job) {
    const index = jobs.indexOf(job);
    if (index >= 0) jobs.splice(index, 1);
  }
  function cancelJob(job) {
    job.cancelled = true;
    timing(job,'cancelled',clock(),{stage:job.phase});
    job.controller?.abort();
    if (job.kind === 'speech') dropCached(job.text);
    if (job === playing) { playing = undefined; disconnectSource(); }
    if (job === generating) { generating = undefined; if (provider === 'local') dropEngine(); }
    remove(job);
    job.audio = undefined;
    job.reject?.(aborted());
  }
  function cancel(id) {
    const job = jobs.find(item => item.id === id);
    const previous = spoken.get(id);
    if (!job && previous === undefined) return false;
    if (previous !== undefined) { dropCached(previous); spoken.delete(id); }
    if (job) cancelJob(job);
    changed(); schedule();
    return true;
  }
  function cancelAll() {
    ++activationVersion;
    for (const job of [...jobs]) cancelJob(job);
    changed();
  }
  function clearCandidate() { candidate = undefined; }
  function prepareCandidate(text) {
    const value = String(text || '').trim();
    if (!value || !enabled || !reference || provider !== 'local' || !engine || generating || jobs.length || value.length > 280) return;
    if (candidate?.text === value || pendingCandidate) return;
    const entry = {text:value,startedAt:clock()};
    candidate = pendingCandidate = entry;
    entry.audio = engine.synthesize(value, reference.mono, reference.rate)
      .catch(() => { if (candidate === entry) clearCandidate(); return null; })
      .finally(() => { entry.readyAt=clock(); if (pendingCandidate === entry) pendingCandidate = undefined; });
  }
  function stop() { enabled = false; clearCandidate(); cancelAll(); }
  function resetVoice() {
    stop(); dropEngine(); sample = undefined;
    audioCache.clear(); cacheBytes = 0; spoken.clear();
  }
  function selectProvider(value) {
    if (!['local','device','cloud'].includes(value)) throw Error('Unknown voice.');
    if (value !== provider) { resetVoice(); provider = value; }
    changed();
  }
  function setDeviceVoice(uri) { if (deviceVoice !== uri) resetVoice(); deviceVoice = uri; changed(); }
  function setCloudReady(ready, clear = false, revision) {
    if (provider === 'cloud' && (clear || cloudRevision !== revision || (cloudReady && !ready))) resetVoice();
    cloudRevision = revision;
    cloudReady = Boolean(ready); changed();
  }
  function openAudience() {
    if (audience.state().audienceOpen) { audience.open(); return; }
    stop(); audience.open();
  }
  function room() { stop(); audience.disconnect(); }
  function checkRoute() {
    if (!audience.state().audienceOpen) return;
    if (provider === 'device') throw Error('Use local personal voice or ElevenLabs for shared tab audio. Installed voices play through the system.');
    if (!audience.state().audienceArmed) throw Error('Enable audio in the Audience tab first.');
  }
  function clearReference() {
    ++referenceVersion;
    reference = undefined;
    if (provider === 'local') {
      sample = undefined;
      audioCache.clear(); cacheBytes = 0; spoken.clear();
      stop();
    }
    dropEngine();
  }

  async function setReference(file) {
    ensureOpen();
    if (!file || typeof file.arrayBuffer !== 'function') throw new Error('Select an audio recording to use as your personal voice.');
    clearReference();
    const version = referenceVersion;
    let decoded;
    try {
      const Offline = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
      const decoder = Offline ? new Offline(1, 1, 24000) : getAudio();
      decoded = await decoder.decodeAudioData(await file.arrayBuffer());
    } catch { throw new Error('This recording could not be decoded. Try a WAV, MP3, or M4A supported by this browser.'); }
    if (closed || version !== referenceVersion) throw aborted();
    const rate = decoded.sampleRate;
    const length = Math.min(decoded.length, Math.floor(rate * 15));
    if (!rate || !decoded.numberOfChannels || length < rate * 3) throw new Error('Choose 5–10 seconds of clear speech from the person whose voice you are using.');
    const mono = new Float32Array(length);
    for (let c = 0; c < decoded.numberOfChannels; c++) {
      const channel = decoded.getChannelData(c);
      for (let i = 0; i < length; i++) mono[i] += channel[i] / decoded.numberOfChannels;
    }
    const prepared = prepareReference(mono, rate);
    if (prepared.length < 3 * 24000) throw Error('Choose at least three seconds of clear speech after leading silence.');
    reference = { mono:prepared, rate:24000, name:file.name || 'Personal voice', seconds:prepared.length / 24000 };
    changed();
    return { name: reference.name, seconds: reference.seconds, recording: monoWave(prepared,24000) };
  }

  async function setEnabled(value) {
    ensureOpen();
    if (!value) { stop(); return false; }
    if (!providerReady()) throw new Error('Select an available voice before enabling playback.');
    checkRoute();
    const version = ++activationVersion;
    if (!audience.state().audienceOpen) await arm();
    if (version !== activationVersion) throw aborted();
    enabled = true; changed();
    return true;
  }

  function schedule() {
    if (closed || pumpScheduled) return;
    pumpScheduled = true;
    queueMicrotask(() => {
      pumpScheduled = false;
      if (closed) return;
      const first = jobs[0];
      if (!playing && first?.phase === 'ready') play(first);
      // At most one prepared utterance waits for the current playback to finish.
      if (generating || jobs.some(job => job.phase === 'ready')) return;
      const next = jobs.find(job => job.phase === 'queued');
      if (next) render(next);
    });
  }

  function fail(job, error, stage) {
    if (job.cancelled || closed) return;
    timing(job,'failed',clock(),{stage});
    if (job === generating) generating = undefined;
    if (job === playing) { playing = undefined; disconnectSource(); }
    remove(job); job.audio = undefined;
    const message = error?.message || 'Personal voice could not play this sentence.';
    if (job.reject) job.reject(error);
    else notify(onError, { id: job.id, message, error, stage, meta: job.meta });
    changed(); schedule();
  }

  function toneAudio() {
    const rate = 24000, samples = new Float32Array(Math.round(rate * 0.22));
    for (let i = 0; i < samples.length; i++) {
      const edge = Math.min(1, i / 240, (samples.length - i) / 480);
      samples[i] = 0.10 * edge * Math.sin(2 * Math.PI * 523.25 * i / rate);
    }
    return { samples, sampleRate: rate };
  }

  async function render(job) {
    generating = job; job.phase = 'generating'; job.synthAt = clock(); changed();
    try {
      if (job.cancelled || closed || generating !== job) return;
      if (job.kind === 'speech' && job.meta.valid && !job.meta.valid()) throw aborted();
      if (job.kind === 'tone') job.audio = toneAudio();
      else if (provider === 'device') { job.audio = { device: true }; job.audioPath = 'device-speech'; }
      else if ((job.kind === 'prepare' || job.kind === 'test') && sample) job.audio = sample;
      else if (job.kind === 'speech' && audioCache.has(job.text)) {
        job.audio = audioCache.get(job.text); job.cacheHit = true; job.audioPath = 'cache';
        // Moving a hit to the end makes eviction least-recently-used.
        audioCache.delete(job.text); audioCache.set(job.text, job.audio);
      }
      else if (provider === 'cloud') {
        job.controller = new AbortController();
        job.audioPath = 'generated'; timing(job,'synthesis-start',clock(),{audioPath:job.audioPath});
        const blob = await requestCloudAudio(job.text, job.controller.signal,
          cloudRevision ? {revision:cloudRevision, confirmedOnly:true} : {configuredOnly:true});
        const decoded = await getAudio().decodeAudioData(await blob.arrayBuffer());
        if (job.cancelled || closed || generating !== job) return;
        job.audio = { samples: decoded.getChannelData(0).slice(), sampleRate: decoded.sampleRate };
        if (job.kind === 'test') sample = job.audio;
        if (job.kind === 'speech') cacheAudio(job.text,job.audio);
      }
      else {
        const selected = reference;
        if (!selected) throw new Error('The reference recording has been cleared.');
        if (!engine) {
          const recordingVersion = referenceVersion;
          const current = createVoiceEngine(message => { if (current === engine && recordingVersion === referenceVersion && !closed) notify(onStatus, message); });
          engine = current;
        }
        const prepared = job.kind === 'speech' && candidate?.text === job.text ? candidate : undefined;
        if (prepared) clearCandidate();
        let audio = prepared && await prepared.audio;
        if (closed || job.cancelled || generating !== job || selected !== reference) return;
        if (audio) {
          job.cacheHit = true; job.audioPath = 'private-preparation';
          timing(job,'synthesis-start',prepared.startedAt,{audioPath:job.audioPath});
          timing(job,'synthesis-ready',prepared.readyAt,{audioPath:job.audioPath});
        } else {
          job.audioPath = 'generated'; timing(job,'synthesis-start',clock(),{audioPath:job.audioPath});
          audio = await engine.synthesize(job.text, selected.mono, selected.rate);
        }
        if (closed || job.cancelled || generating !== job || selected !== reference) return;
        job.audio = audio;
        if (job.kind === 'prepare' || job.kind === 'test') sample = audio;
        if (job.kind === 'speech') cacheAudio(job.text, audio);
      }
      if (job.cancelled || closed || generating !== job) return;
      generating = undefined; job.readyAt = clock(); job.phase = 'ready';
      if (job.audioPath === 'generated') timing(job,'synthesis-ready',job.readyAt,{audioPath:job.audioPath});
      if (job.audioPath !== 'device-speech') timing(job,'audio-ready',job.readyAt,{audioPath:job.audioPath,cacheHit:job.cacheHit === true});
      if (job.kind === 'prepare') {
        remove(job);
        job.resolve({ seconds: job.audio.samples ? job.audio.samples.length / job.audio.sampleRate : 0, sampleRate: job.audio.sampleRate });
      }
      changed(); schedule();
    } catch (error) { fail(job, error, 'synthesis'); }
  }

  function play(job) {
    const valid = () => !closed && !job.cancelled && (job.kind !== 'speech' || !job.meta.valid || job.meta.valid());
    const ended = (at = clock(), details = {}) => {
      if (job.cancelled || playing !== job || closed) return;
      if (source) { source.disconnect(); source = undefined; }
      utterance = undefined; playing = undefined;
      remove(job); job.audio = undefined;
      timing(job,'playback-end',at,details);
      const event = { id: job.id, text: job.text, startedAt: job.startedAt, finishedAt: at, meta: job.meta };
      if (job.kind === 'speech') {
        spoken.set(job.id, job.text);
        if (spoken.size > 256) spoken.delete(spoken.keys().next().value);
        notify(onSpoken, event);
      }
      job.resolve?.(event); changed(); schedule();
    };
    const started = (at, details = {}) => {
      job.startedAt = at;
      timing(job,'playback-start',at,{audioPath:job.audioPath,...details});
      if (job.kind === 'speech') {
        const endedAt = endTimestamp(job.meta.endedAt, at);
        notify(onLatency, { id: job.id, text: job.text, endedAt, startedAt: at,
          endToAudioMs: endedAt === null ? null : at - endedAt, synthesisMs: job.readyAt - job.synthAt,
          queueMs: job.synthAt - job.enqueuedAt, playbackWaitMs: at - job.readyAt,
          cacheHit: job.cacheHit === true, meta: job.meta });
      }
      changed();
    };
    try {
      if (!valid()) throw aborted();
      playing = job; job.phase = 'playing';
      if (audience.state().audienceOpen && job.kind !== 'test') {
        if (job.audio.device) throw Error('Device voice plays through the system. Select a generated voice for a call.');
        audience.play(job.audio, valid, started, ended, error => fail(job,error,'playback'));
      } else if (job.audio.device) {
        const voice = selectedDeviceVoice();
        if (!voice) throw Error('No installed voice is available.');
        utterance = new SpeechSynthesisUtterance(job.text);
        utterance.voice = voice; utterance.lang = voice.lang;
        utterance.onstart = () => started(clock());
        utterance.onend = () => ended();
        utterance.onerror = () => fail(job, Error('Device speech could not play.'), 'playback');
        timing(job,'device-speech-request',clock(),{audioPath:'device-speech'});
        speechSynthesis.speak(utterance);
      } else {
        if (!armed || context?.state !== 'running') throw Error('Playback paused. Activate audio and try again.');
        const {samples, sampleRate} = job.audio;
        const buffer = context.createBuffer(1,samples.length,sampleRate);
        buffer.copyToChannel(samples,0); source = context.createBufferSource();
        source.buffer = buffer; source.connect(bus); source.onended = () => ended();
        const scheduled = context.currentTime;
        source.start(); started(clock(),{estimatedOutputAtMs:estimateOutputMs(context,scheduled)});
      }
    } catch (error) { fail(job,error,'playback'); }
  }

  function enqueue(id, text, meta = {}) {
    const sentence = typeof text === 'string' ? text.trim() : '';
    if (closed || !enabled || !providerReady() || id == null || !sentence || (spoken.get(id) === sentence && meta.replay !== true) || jobs.some(job => job.id === id)) return false;
    if (jobs.length >= QUEUE_LIMIT) { notify(onStatus, 'Voice queue full. This sentence will stay in captions.'); return false; }
    const job = { id, attempt:++playbackAttempt, text:sentence, meta:meta || {}, kind:'speech',
      phase:'queued', enqueuedAt:clock(), provider, route:audience.state().audienceOpen ? 'audience-tab' : 'room' };
    jobs.push(job);
    timing(job,'queued',job.enqueuedAt,{inputEndedAtMs:endTimestamp(job.meta.endedAt,job.enqueuedAt)});
    changed(); schedule(); return true;
  }

  async function test(kind) {
    ensureOpen();
    if (kind !== 'tone' && !providerReady()) throw new Error('Choose an available voice before testing.');
    if (kind === 'prepare' && provider !== 'local') return;
    if (kind === 'tone' && audience.state().audienceOpen && !audience.state().audienceArmed) throw Error('Enable audio in the Audience tab first.');
    const version = activationVersion;
    if (kind === 'test' || (kind === 'tone' && !audience.state().audienceOpen)) await arm();
    if (version !== activationVersion) throw aborted();
    if (jobs.length >= QUEUE_LIMIT) throw new Error('Voice queue full. Wait for a sentence to finish before testing.');
    return new Promise((resolve, reject) => {
      jobs.push({ id: `__live_test_${++testId}`, kind, text: kind === 'tone' ? '' : SAMPLE_TEXT,
        meta: {}, phase: 'queued', enqueuedAt: clock(), resolve, reject });
      changed(); schedule();
    });
  }

  async function onDeviceChange() {
    if (closed || !route.id) return;
    const previous = route.id, version = routeVersion;
    try {
      const available = await listOutputs();
      if (closed || routeVersion !== version || available.some(device => device.id === previous)) return;
      stop();
      await chooseOutput('');
      notify(onStatus, 'The selected output disconnected. Voice is off. Choose an output before enabling it again.');
    } catch { /* The browser can withhold device information when the page is hidden. */ }
  }
  devices?.addEventListener?.('devicechange', onDeviceChange);

  async function close() {
    if (closed) return;
    closed = true; armed = false; audience.dispose(); clearReference(); spoken.clear(); ++routeVersion;
    devices?.removeEventListener?.('devicechange', onDeviceChange);
    if (context) context.onstatechange = null;
    if (element) { element.pause(); element.srcObject = null; }
    for (const track of bridge?.stream.getTracks() || []) track.stop();
    bus?.disconnect();
    if (context && context.state !== 'closed') await context.close();
  }

  queueMicrotask(() => { if (!closed) changed(); });
  return { getState, selectProvider, setCloudReady, setDeviceVoice, openAudience, useRoom: room,
    prepareCandidate, clearCandidate, setPublicCaption: text => audience.setCaption(String(text || '')), setReference, clearReference, arm, setEnabled, listOutputs, chooseOutput, requestOutput,
    enqueue, cancel, cancelAll, stop, close, prepareVoice: () => test('prepare'),
    testVoice: () => test('test'), testTone: () => test('tone') };
}
