import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRentakServer } from '../server.mjs';

const ok = (body, status = 200) => Response.json(body, { status });
const clip = () => new Blob(['RIFF sample bytes for the fake provider'], { type: 'audio/wav' });
function form(consent = 'true') {
  const body = new FormData();
  body.set('sample', clip(), 'private-file-name.wav');
  body.set('name', 'Test voice');
  body.set('consent', consent);
  return body;
}
function mockProvider() {
  const calls = [];
  const provider = { calls, pending: false, verified: false, deleteStatus: 200, ttsStatus: 200, gate: null };
  provider.fetch = async (url, init) => {
    assert.equal(init.headers['xi-api-key'], 'test-key');
    assert.equal(init.redirect, 'error');
    const u = new URL(url);
    const route = u.pathname;
    calls.push({ method: init.method || 'GET', route });
    if (provider.failure) return provider.failure.clone();
    if (route === '/v1/voices/add') {
      assert.equal(init.body.get('name'), 'Test voice');
      assert.equal(init.body.get('files').name, 'sample.wav');
      assert.equal(init.body.has('consent'), false);
      assert.equal(await init.body.get('files').text(), await clip().text());
      if (provider.gate) await provider.gate;
      return ok({ voice_id: 'mock_clone', requires_verification: provider.pending });
    }
    if (route.startsWith('/v1/text-to-speech/')) {
      const message = JSON.parse(init.body);
      assert.equal(typeof message.text, 'string');
      assert.equal(message.model_id, 'eleven_flash_v2_5');
      if (provider.ttsStatus !== 200) return ok({ detail: { status: 'quota_exceeded', message: 'sensitive upstream detail' } }, provider.ttsStatus);
      return new Response('ID3test', { headers: { 'Content-Type': 'audio/mpeg' } });
    }
    if (init.method === 'DELETE') return ok({}, provider.deleteStatus);
    return ok({ voice_verification: { is_verified: provider.verified, requires_verification: !provider.verified } });
  };
  return provider;
}

async function fixture(t, overrides = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'rentak-api-test-'));
  const publicDir = path.join(dir, 'public');
  const stateDir = path.join(dir, 'state');
  await mkdir(publicDir);
  await writeFile(path.join(publicDir, 'index.html'), '<h1>Rentak</h1>');
  await writeFile(path.join(publicDir, 'sample.wasm'), '012345');
  const provider = mockProvider();
  let server, port, url;
  async function start() {
    server = createRentakServer({ apiKey: 'test-key', defaultVoice: '', fetchImpl: provider.fetch, publicDir, stateDir, ...overrides });
    server.listen(port || 0, '127.0.0.1');
    await once(server, 'listening');
    port = server.address().port;
    url = 'http://127.0.0.1:' + port;
  }
  async function stop() {
    if (!server.listening) return;
    const done = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await done;
  }
  await start();
  t.after(async () => { await stop(); await rm(dir, { recursive: true, force: true }); });
  let personNumber = 0;
  const browser = () => {
    let cookie = '', id = '';
    return {
      async request(route, options = {}) {
        const response = await fetch(url + route, { ...options, headers: {
          Connection: 'close',
          ...(cookie && { Cookie: cookie }), ...(options.method && options.method !== 'GET' && { Origin: url }),
          ...(id && {'X-Rentak-Account':id}),
          ...options.headers
        } });
        if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
        return response;
      },
      async enroll() {
        const response = await this.request('/api/account/register', {method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({username:'Person '+(++personNumber),password:'fixture password'})});
        assert.equal(response.status,201); id=(await response.json()).account.id;
        assert.equal((await this.request('/api/account/typing',{method:'POST'})).status,200);
        return response;
      },
      async status() { if(!id)await this.enroll(); return (await this.request('/api/voice/status')).json(); },
      clone(body = form()) { return this.request('/api/voice/clone', { method: 'POST', body }); },
      speak(text) { return this.request('/api/voice/speak', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) }); },
      forget() { return this.request('/api/voice/clone', { method: 'DELETE' }); }
    };
  };
  return { browser, provider, stateDir, url, async restart() { await stop(); await start(); } };
}

test('clone, speak, remember across a restart, and delete an owned voice', async t => {
  const f = await fixture(t);
  const person = f.browser(), second = f.browser();
  assert.equal((await person.status()).source, 'none');
  assert.equal((await second.status()).source, 'none');
  const created = await person.clone();
  assert.equal(created.status, 201);
  const {revision, ...createdProfile} = await created.json();
  assert.ok(revision);
  assert.deepEqual(createdProfile, { configured: true, source: 'clone', ready: true, requiresVerification: false, canDelete: true, name: 'Test voice', confirmed:false });
  const selection = '/api/voice/selection';
  const confirm = body => ({method:'POST',body});
  assert.equal((await second.request(selection,confirm(revision))).status,409);
  assert.equal((await person.request(selection,confirm('outdated'))).status,409);
  const spoken = await person.speak('Thursday after four');
  assert.equal(spoken.headers.get('Content-Type'), 'audio/mpeg');
  assert.equal(await spoken.text(), 'ID3test');
  const speakConfirmed = () => person.request('/api/voice/speak', {method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({text:'Thursday after four', revision, confirmedOnly:true})});
  assert.equal((await speakConfirmed()).status,409);
  assert.equal((await person.request(selection,confirm(revision))).status,200);
  assert.equal((await speakConfirmed()).status,200);
  assert.equal((await person.request(selection,{method:'DELETE',body:'outdated'})).status,409);
  assert.equal((await person.request('/api/voice/clone',{method:'DELETE',body:'outdated'})).status,409);
  assert.equal((await person.status()).confirmed,true);
  assert.equal((await second.speak('Hello')).status, 409);
  assert.equal((await second.forget()).status, 200);
  assert.equal(f.provider.calls.filter(x => x.method === 'DELETE').length, 0);
  const [record] = (await readdir(f.stateDir)).filter(name => name.endsWith('.json'));
  const stored = await readFile(path.join(f.stateDir, record), 'utf8');
  assert.ok(!/RIFF|private-file|test-key|Thursday/.test(stored));
  await f.restart();
  assert.equal((await person.status()).ready, true);
  assert.equal((await person.status()).confirmed, true);
  assert.equal((await person.request(selection,{method:'DELETE'})).status,200);
  assert.equal((await person.status()).confirmed, false);
  assert.equal((await speakConfirmed()).status,409);
  assert.equal((await person.clone()).status, 409);
  assert.equal((await person.forget()).status, 200);
  assert.equal((await person.status()).source, 'none');
  assert.equal((await person.forget()).status, 200);
  assert.equal(f.provider.calls.filter(x => x.method === 'DELETE').length, 1);
});

test('adding the first API key makes an existing browser session ready without restarting', async t => {
  let config = { apiKey: '', defaultVoice: '' };
  const f = await fixture(t, { apiKey: '', initialVoiceConfig: () => config });
  const browser = f.browser();
  assert.equal((await browser.status()).configured, false);
  config = { apiKey: 'fixture-key', defaultVoice: 'existing_voice' };
  const status = await browser.status();
  assert.equal(status.ready, true);
  assert.equal(status.source, 'configured');
  assert.equal(f.provider.calls.length, 0);
});

test('stopping a cloud utterance aborts provider synthesis and frees the session for its correction', {timeout:5000}, async t => {
  const started = Promise.withResolvers(), stopped = Promise.withResolvers();
  const fetchImpl = async (_url, options) => {
    if (JSON.parse(options.body).text === 'Revised phrase') return new Response('audio', {headers:{'content-type':'audio/mpeg'}});
    started.resolve();
    await new Promise((_resolve,reject) => options.signal.addEventListener('abort', () => {
      stopped.resolve();
      reject(options.signal.reason);
    }, {once:true}));
  };
  const f = await fixture(t, {defaultVoice:'existing_voice', fetchImpl});
  const client = f.browser();
  await client.status();
  const controller = new AbortController();
  const pending = client.request('/api/voice/speak', {method:'POST',signal:controller.signal,
    headers:{'Content-Type':'application/json'},body:JSON.stringify({text:'Earlier phrase'})});
  await started.promise;
  controller.abort();
  await assert.rejects(pending, {name:'AbortError'});
  await stopped.promise;
  assert.equal((await client.speak('Revised phrase')).status, 200);
});

test('verification blocks speech until the provider confirms verification', async t => {
  const f = await fixture(t);
  f.provider.pending = true;
  const browser = f.browser();
  await browser.status();
  assert.equal((await (await browser.clone()).json()).requiresVerification, true);
  assert.equal((await browser.speak('Hello')).status, 409);
  f.provider.verified = true;
  assert.equal((await browser.status()).ready, true);
  assert.equal((await browser.speak('Hello')).status, 200);
});

test('a guest created first cannot claim the configured voice or laptop camera', async t => {
  const f = await fixture(t, {defaultVoice:'owner_voice', laptopCameraUrl:'http://127.0.0.1:8070/' + 'a'.repeat(22) + '/stream.mjpg'});
  const guest = f.browser();
  const created = await guest.request('/api/account/guest',{method:'POST'});
  assert.equal(created.status,201);
  const {account} = await created.json();
  assert.equal(account.configuredLaptopCamera,undefined);
  const headers = {'X-Rentak-Account':account.id};
  assert.equal((await guest.request('/api/account/typing',{method:'POST',headers})).status,200);
  assert.equal((await (await guest.request('/api/voice/status',{headers})).json()).source,'none');
  const owner = f.browser(), other = f.browser();
  assert.equal((await owner.status()).source,'configured');
  assert.equal((await (await owner.request('/api/account/session')).json()).account.configuredLaptopCamera,true);
  assert.equal((await other.status()).source,'none');
  assert.equal((await (await other.request('/api/account/session')).json()).account.configuredLaptopCamera,undefined);
});

test('configured voice survives delete, personal clone takes precedence and can be forgotten', async t => {
  const f = await fixture(t, { defaultVoice: 'existing_voice' });
  const browser = f.browser();
  assert.deepEqual(await browser.status(), { configured: true, source: 'configured', ready: true, requiresVerification: false, canDelete: false, name: 'Configured voice', confirmed:false, revision:null });
  const guarded = guard => browser.request('/api/voice/speak',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({text:'Hello',...guard})});
  assert.equal((await guarded({configuredOnly:true})).status,200);
  await browser.speak('Hello');
  assert.match(f.provider.calls.at(-1).route, /existing_voice$/);
  await browser.forget();
  assert.equal(f.provider.calls.filter(x => x.method === 'DELETE').length, 0);
  await browser.clone();
  const calls = f.provider.calls.length;
  assert.equal((await guarded({configuredOnly:true})).status,409);
  assert.equal((await guarded({selectedOnly:true})).status,409);
  assert.equal(f.provider.calls.length,calls);
  await browser.speak('Hello');
  assert.match(f.provider.calls.at(-1).route, /mock_clone$/);
  f.provider.deleteStatus = 503;
  assert.equal((await browser.forget()).status, 502);
  assert.equal((await browser.status()).source, 'clone');
  f.provider.deleteStatus = 404;
  assert.equal((await (await browser.forget()).json()).source, 'configured');
});

test('mutations check same-origin, request session, consent, content and budget before using the provider', async t => {
  const f = await fixture(t);
  const browser = f.browser();
  assert.equal((await browser.clone()).status, 401);
  const response = await browser.enroll();
  assert.match(response.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  assert.equal((await fetch(f.url + '/api/voice/clone', { method: 'POST', body: form() })).status, 403);
  assert.equal((await browser.request('/api/voice/clone', { method: 'POST', body: form(), headers: { Origin: 'https://unrelated.example' } })).status, 403);
  assert.equal((await browser.request('/api/voice/status', { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal((await browser.clone(form('false'))).status, 400);
  const wrong = form();
  wrong.set('sample', new Blob(['x'], { type: 'text/html' }), 'sample.wav');
  assert.equal((await browser.clone(wrong)).status, 415);
  const large = form();
  large.set('sample', new Blob([new Uint8Array(12 * 1024 * 1024 + 1)], { type: 'audio/wav' }), 'big.wav');
  assert.equal((await browser.clone(large)).status, 413);
  const hostStatus = await new Promise((resolve, reject) => {
    http.get(f.url + '/api/voice/status', { headers: { Host: 'unrelated.example' } }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  assert.equal(hostStatus, 403);
  assert.equal(f.provider.calls.length, 0);
  await browser.clone();
  assert.equal((await browser.speak('x'.repeat(501))).status, 400);
  f.provider.ttsStatus = 401;
  const quota = await browser.speak('Hello');
  assert.equal(quota.status, 402);
  assert.equal((await quota.json()).code, 'provider_quota');
});

test('provider refusals identify the failed voice operation and omit private provider text', async t => {
  const f = await fixture(t, {defaultVoice:'configured_voice'});
  const person = f.browser();
  await person.enroll();
  const privateText = 'private-provider-text-and-filename.wav';
  async function check(call, status, detail, expectedCode, expectedMessage) {
    f.provider.failure = ok({detail:{message:privateText, ...detail}},status);
    const response = await call();
    assert.ok(!response.ok);
    const body = await response.json();
    assert.equal(body.code,expectedCode);
    assert.match(body.error,expectedMessage);
    assert.doesNotMatch(JSON.stringify(body), /private-provider|test-key|sample bytes/);
  }
  const clone = () => person.clone(), speak = () => person.speak('Hello');
  await check(clone,401,{code:'invalid_api_key'},'provider_key',/ELEVENLABS_API_KEY/);
  await check(clone,401,{code:'unauthorized',status:'missing_permissions',
    message:'The API key is missing the permission voices_write. '+privateText},'provider_permission',/create a voice clone.*Voices \(Write\)/);
  await check(clone,403,{code:'forbidden',status:'feature_not_available'},'provider_plan',/plan.*Instant Voice Cloning/);
  await check(speak,403,{code:'insufficient_permissions'},'provider_permission',/generate speech.*Text to Speech/);
  await check(speak,401,{status:'quota_exceeded'},'provider_quota',/credit balance/);
  await check(speak,402,{code:'insufficient_credits'},'provider_quota',/credit limit/);
  await check(speak,403,{code:'subscription_required'},'provider_plan',/plan.*speech generation/);
  await check(speak,402,{code:'payment_issue'},'provider_billing',/billing/);
  await check(speak,403,{code:privateText},'provider_access',/refused to generate speech.*workspace access/);
  f.provider.failure = null;
  f.provider.pending = true;
  assert.equal((await person.clone()).status,201);
  await check(() => person.request('/api/voice/status'),401,{code:'unauthorized',status:'missing_permissions',
    message:'The API key is missing the permission voices_read. '+privateText},'provider_permission',/verification status.*Voices \(Read\)/);
  await check(() => person.forget(),403,{status:'missing_permissions'},'provider_permission',/delete the voice clone.*Voices \(Write\)/);
});

test('simultaneous clone requests create one provider resource', async t => {
  const f = await fixture(t);
  const browser = f.browser();
  await browser.status();
  let release;
  f.provider.gate = new Promise(resolve => { release = resolve; });
  const first = browser.clone();
  let spins = 0;
  while (!f.provider.calls.length && spins++ < 100) await new Promise(resolve => setTimeout(resolve, 5));
  try { assert.equal((await browser.clone()).status, 409); }
  finally { release(); }
  assert.equal((await first).status, 201);
  assert.equal(f.provider.calls.length, 1);
});

test('missing key leaves the website and captions usable; static server supports HEAD and ranges', async t => {
  const f = await fixture(t, { apiKey: '' });
  const browser = f.browser();
  const status = await browser.status();
  assert.equal(status.configured, false);
  assert.equal(status.ready, false);
  assert.equal((await browser.clone()).status, 503);
  assert.equal((await browser.request('/')).status, 200);
  const head = await fetch(f.url + '/sample.wasm', { method: 'HEAD' });
  assert.equal(head.headers.get('content-type'), 'application/wasm');
  assert.equal(head.headers.get('content-length'), '6');
  assert.equal(await head.text(), '');
  const ranged = await browser.request('/sample.wasm', { headers: { Range: 'bytes=2-4' } });
  assert.equal(ranged.status, 206);
  assert.equal(await ranged.text(), '234');
  assert.equal((await browser.request('/sample.wasm', { headers: { Range: 'bytes=10-' } })).status, 416);
  assert.equal((await browser.request('/.env')).status, 404);
  assert.equal((await browser.request('/%2e%2e%2fstate/session-key')).status, 404);
  assert.equal(f.provider.calls.length, 0);
});
