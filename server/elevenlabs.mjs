import { createHash } from 'node:crypto';
import { ApiError, json, readBody } from './http.mjs';

const MAX_SAMPLE = 12 * 1024 * 1024;
const MAX_TEXT = 500;
const PROVIDER = 'https://api.elevenlabs.io/v1';
const revision = profile => createHash('sha256').update(profile.id).digest('base64url');
const validId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
const unsupported = () => new ApiError(415, 'content_type', 'Choose a supported audio file.');
const formats = new Map(Object.entries({
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav',
  'audio/wave': 'wav', 'audio/vnd.wave': 'wav', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a',
  'audio/aac': 'aac', 'audio/x-aac': 'aac', 'audio/flac': 'flac', 'audio/x-flac': 'flac',
  'audio/ogg': 'ogg', 'application/ogg': 'ogg', 'audio/webm': 'webm'
}));

async function cloneInput(req) {
  const type = req.headers['content-type'] || '';
  if (!/^multipart\/form-data;/i.test(type)) throw unsupported();
  const body = await readBody(req, MAX_SAMPLE + 64 * 1024);
  let data;
  try { data = await new Response(body, { headers: { 'Content-Type': type } }).formData(); }
  catch { throw new ApiError(400, 'invalid_form', 'The audio upload could not be read.'); }
  if (data.getAll('consent').length !== 1 || data.get('consent') !== 'true') {
    throw new ApiError(400, 'consent_required', 'Confirm permission to send this recording to ElevenLabs for voice cloning.');
  }
  const name = data.get('name');
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 80 || /[\u0000-\u001f]/.test(name)) {
    throw new ApiError(400, 'invalid_name', 'Enter a voice name of up to 80 characters.');
  }
  const sample = data.get('sample');
  if (!(sample instanceof Blob) || !sample.size || data.getAll('sample').length !== 1) {
    throw new ApiError(400, 'sample_required', 'Choose one nonempty audio recording.');
  }
  if (sample.size > MAX_SAMPLE) throw new ApiError(413, 'too_large', 'Choose a recording of up to 12 MiB.');
  const ext = formats.get(sample.type.split(';')[0].toLowerCase());
  if (!ext) throw unsupported();
  const form = new FormData();
  form.set('name', name.trim());
  // Do not disclose a local filename that might contain identifying information.
  form.append('files', sample, 'sample.' + ext);
  return { form, name: name.trim() };
}

function limited(counter, limit, interval, amount = 1) {
  const now = Date.now();
  if (!counter.since || now - counter.since >= interval) { counter.since = now; counter.count = 0; }
  if (counter.count + amount > limit) throw new ApiError(429, 'rate_limited', 'Voice request limit reached. Please try again later.');
  counter.count += amount;
}

const voiceOperations = {
  create: {action:'create a voice clone', permission:'Voices (Write)', feature:'Instant Voice Cloning'},
  read: {action:'check the voice verification status', permission:'Voices (Read)', feature:'voice status checks'},
  delete: {action:'delete the voice clone', permission:'Voices (Write)', feature:'voice management'},
  speak: {action:'generate speech', permission:'Text to Speech', feature:'speech generation with this voice and model'}
};

function providerError(status, detail, operation) {
  // Some responses put a broad "unauthorized" in code and the specific reason
  // in status. Match known reasons across both fields; never forward provider text.
  const reasons = [detail?.code,detail?.status].filter(value => typeof value === 'string');
  const has = (...values) => values.some(value => reasons.includes(value));
  if (reasons.some(reason => /verification|voice_not_verified/.test(reason)))
    return new ApiError(409, 'verification_required', 'Complete voice verification in ElevenLabs and refresh voice setup.');
  if (has('invalid_api_key','missing_api_key')) {
    return new ApiError(502, 'provider_key', 'ElevenLabs could not authenticate the server API key. Check ELEVENLABS_API_KEY in the local .env file. Restart the local server after changing the key.');
  }
  if (has('missing_permissions','insufficient_permissions')) {
    return new ApiError(502, 'provider_permission', 'ElevenLabs denied permission to ' + operation.action + '. Check that the server API key and its workspace role allow ' + operation.permission + '.');
  }
  if (has('feature_not_available','subscription_required','can_not_use_instant_voice_cloning')) {
    return new ApiError(403, 'provider_plan', 'ElevenLabs reports that this workspace plan does not include ' + operation.feature + '. Check the subscription for the workspace that issued the API key.');
  }
  if (has('workspace_access_denied','voice_access_denied','model_access_denied')) {
    return new ApiError(502, 'provider_access', 'ElevenLabs denied access to ' + operation.action + '. Check that the server key belongs to the intended workspace and that the workspace has access to the requested resource.');
  }
  if (has('quota_exceeded','insufficient_credits')) {
    return new ApiError(402, 'provider_quota', 'ElevenLabs reports insufficient quota. Check the workspace credit balance and the credit limit on the server API key.');
  }
  if (has('voice_limit_reached')) {
    return new ApiError(409, 'provider_voice_limit', 'The ElevenLabs workspace has reached its voice limit. Check available voice slots in My Voices.');
  }
  if (has('payment_issue','payment_required') || status === 402) {
    return new ApiError(402, 'provider_billing', 'ElevenLabs requires payment for this request. Check billing for the workspace that issued the API key.');
  }
  if (status === 401 || status === 403) {
    return new ApiError(502, 'provider_access', 'ElevenLabs refused to ' + operation.action + '. Check the server key’s ' + operation.permission + ' permission and workspace access. Review the request in ElevenLabs for the specific reason.');
  }
  if (status === 429) return new ApiError(429, 'provider_busy', 'ElevenLabs is busy or rate-limited. Try again shortly.');
  if (status === 404) return new ApiError(404, 'provider_missing', 'ElevenLabs could not find this voice.');
  if (status === 400 || status === 422) return new ApiError(422, 'provider_input', 'ElevenLabs could not process the input. Check the recording or phrase.');
  return new ApiError(502, 'provider_error', 'ElevenLabs could not complete the request.');
}

export function createVoiceService({ apiKey, defaultVoice, profileStore, fetchImpl }) {
  if (defaultVoice && !validId(defaultVoice)) throw new Error('Invalid ELEVENLABS_VOICE_ID.');
  const active = new Set();
  const cloneBudget = {}, generationBudget = {}, charactersBudget = {};
  let running = 0;
  function view(profile, configuredVoice) {
    const source = profile ? 'clone' : configuredVoice ? 'configured' : 'none';
    return { configured: Boolean(apiKey), source, ready: Boolean(apiKey && source !== 'none' && !profile?.needsCheck),
      requiresVerification: Boolean(profile?.needsCheck), canDelete: Boolean(profile), name: profile?.name || (configuredVoice ? 'Configured voice' : ''),
      confirmed: profile?.confirmed === true, revision: profile ? revision(profile) : null };
  }
  async function request(endpoint, options = {}) {
    const headers = { ...options.headers, 'xi-api-key': apiKey };
    const timeout = AbortSignal.timeout(60000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    try {
      return await fetchImpl(PROVIDER + endpoint, { ...options, headers, redirect: 'error', signal });
    } catch {
      throw new ApiError(502, 'provider_unavailable', 'Unable to reach ElevenLabs. Check the connection and refresh voice setup before retrying.');
    }
  }
  async function ensureSuccessful(response, operation) {
    if (response.ok) return;
    let detail;
    try { detail = (await response.json()).detail; } catch {}
    throw providerError(response.status, detail, operation);
  }
  async function refresh(owner, profile) {
    if (!apiKey || !profile?.needsCheck || Date.now() - (profile.lastChecked || 0) < 5000) return profile;
    profile.lastChecked = Date.now();
    await profileStore.put(owner, profile);
    const response = await request('/voices/' + profile.id);
    await ensureSuccessful(response, voiceOperations.read);
    const check = (await response.json()).voice_verification;
    if (check?.is_verified === true || check?.requires_verification === false) {
      profile.needsCheck = false;
      await profileStore.put(owner, profile);
    }
    return profile;
  }
  async function create(owner, req, res, current, checkSession) {
    if (current) throw new ApiError(409, 'clone_exists', 'Remove the current personal voice before creating another one.');
    const { form, name } = await cloneInput(req);
    checkSession();
    limited(cloneBudget, 4, 60 * 60 * 1000);
    const response = await request('/voices/add', { method: 'POST', body: form });
    await ensureSuccessful(response, voiceOperations.create);
    const result = await response.json();
    if (!validId(result.voice_id) || result.voice_id === defaultVoice || typeof result.requires_verification !== 'boolean') {
      throw new ApiError(502, 'provider_response', 'ElevenLabs returned an unrecognized clone response. Check My Voices before retrying.');
    }
    const profile = { id: result.voice_id, name, needsCheck: result.requires_verification };
    try { await profileStore.put(owner, profile); }
    catch {
      // The provider may already have created a billable resource.
      try {
        const cleanup = await request('/voices/' + result.voice_id, { method: 'DELETE' });
        await ensureSuccessful(cleanup, voiceOperations.delete);
      } catch { throw new ApiError(500, 'cleanup_required', 'Local storage failed. Check My Voices in ElevenLabs and remove the newly created voice there.'); }
      throw new ApiError(500, 'storage_error', 'Local storage failed. The new voice was removed at ElevenLabs.');
    }
    json(res, 201, view(profile));
  }
  async function forget(owner, res, profile, configuredVoice) {
    if (profile && profile.id !== defaultVoice) {
      const response = await request('/voices/' + profile.id, { method: 'DELETE' });
      if (response.status !== 404) await ensureSuccessful(response, voiceOperations.delete);
    }
    if (profile) await profileStore.remove(owner);
    json(res, 200, view(null,configuredVoice));
  }
  async function speak(owner, req, res, profile, configuredVoice, checkSession) {
    const id = profile?.id || configuredVoice;
    if (!id) throw new ApiError(409, 'no_voice', 'Choose a personal or configured voice in setup.');
    if (profile?.needsCheck) throw providerError(409, {code:'verification_required'}, voiceOperations.speak);
    if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) throw new ApiError(415, 'content_type', 'Send a JSON phrase.');
    const bytes = await readBody(req, 8192);
    checkSession();
    let body;
    try { body = JSON.parse(bytes.toString('utf8')); }
    catch { throw new ApiError(400, 'invalid_json', 'The phrase must be valid JSON.'); }
    if ((body?.configuredOnly === true && profile) ||
        (body?.selectedOnly === true && profile && !profile.confirmed) ||
        (body?.revision && (!profile || body.revision !== revision(profile))) ||
        (body?.confirmedOnly === true && !profile?.confirmed)) {
      throw new ApiError(409, 'voice_changed', 'Your confirmed voice changed. Reopen Live to load the current voice.');
    }
    const text = typeof body?.text === 'string' ? body.text.trim() : '';
    if (!text || Array.from(text).length > MAX_TEXT) throw new ApiError(400, 'invalid_text', 'Enter a phrase of 1 to 500 characters.');
    if (res.destroyed) return;
    const disconnected = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded) disconnected.abort();
    });
    limited(generationBudget, 120, 60000);
    limited(charactersBudget, 6000, 60000, Array.from(text).length);
    const response = await request('/text-to-speech/' + id + '?output_format=mp3_44100_128', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
      body: JSON.stringify({ text, model_id: 'eleven_flash_v2_5' }), signal: disconnected.signal
    });
    try { await ensureSuccessful(response, voiceOperations.speak); }
    catch (e) {
      if (profile && e.code === 'verification_required') await profileStore.put(owner, { ...profile, needsCheck: true });
      throw e;
    }
    if (!(response.headers.get('content-type') || '').toLowerCase().startsWith('audio/')) {
      throw new ApiError(502, 'invalid_audio', 'ElevenLabs returned no playable audio.');
    }
    const audio = Buffer.from(await response.arrayBuffer());
    if (!audio.length) throw new ApiError(502, 'invalid_audio', 'ElevenLabs returned empty audio.');
    checkSession();
    res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': audio.length, 'Cache-Control': 'no-store' });
    res.end(audio);
  }

  async function validateRevision(req, profile, checkSession, required = false) {
    const input = await readBody(req, 1024);
    checkSession();
    if ((required || input.length > 0) && (!profile || input.toString('utf8') !== revision(profile)))
      throw new ApiError(409, 'voice_changed', 'Your voice changed. Refresh voice setup before continuing.');
  }

  async function select(req, res, owner, profile, configuredVoice, checkSession) {
    const confirm = req.method === 'POST';
    await validateRevision(req, profile, checkSession, confirm);
    if (confirm && (!apiKey || profile.needsCheck))
      throw new ApiError(409, 'voice_changed', 'Check the voice status and preview the current clone before confirming it.');
    if (profile && Boolean(profile.confirmed) !== confirm) {
      profile = { ...profile, confirmed: confirm };
      await profileStore.put(owner, profile);
    }
    json(res, 200, view(profile, configuredVoice));
  }

  return async function voice(req, res, pathname, owner, firstOwner, checkSession) {
    const statusOnly = pathname === '/api/voice/status' && req.method === 'GET';
    const cloning = pathname === '/api/voice/clone' && req.method === 'POST';
    const deleting = pathname === '/api/voice/clone' && req.method === 'DELETE';
    const speaking = pathname === '/api/voice/speak' && req.method === 'POST';
    const selecting = pathname === '/api/voice/selection' && ['POST','DELETE'].includes(req.method);
    if (!statusOnly && !cloning && !deleting && !speaking && !selecting) throw new ApiError(404, 'not_found', 'Unknown voice operation.');
    const configuredVoice = firstOwner ? defaultVoice : '';
    if (active.has(owner) || running >= 8) throw new ApiError(409, 'busy', 'A voice operation is in progress. Try again when it finishes.');
    active.add(owner);
    running++;
    try {
      const profile = await profileStore.get(owner);
      checkSession();
      if (statusOnly) {
        const current = await refresh(owner, profile);
        checkSession();
        json(res, 200, view(current,configuredVoice));
      } else if (selecting) {
        await select(req, res, owner, profile, configuredVoice, checkSession);
      } else {
        if (!apiKey) throw new ApiError(503, 'not_configured', 'Add ELEVENLABS_API_KEY to the local .env file and select Check status.');
        if (cloning) await create(owner, req, res, profile,checkSession);
        if (deleting) {
          await validateRevision(req, profile, checkSession);
          await forget(owner, res, profile,configuredVoice);
        }
        if (speaking) await speak(owner, req, res, profile,configuredVoice,checkSession);
      }
    } finally { active.delete(owner); running--; }
  };
}
