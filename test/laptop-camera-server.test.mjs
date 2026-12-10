import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRentakServer } from '../server.mjs';

const streamPath = '/abcdefghijklmnopqrstuw/stream.mjpg';
const type = 'multipart/x-mixed-replace; boundary=frame';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  return 'http://127.0.0.1:' + server.address().port;
}

async function setup(t, options = {}) {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'rentak-laptop-camera-'));
  const app = createRentakServer({stateDir, ...options});
  const origin = await listen(t, app);
  t.after(() => rm(stateDir, {recursive:true, force:true}));
  const local = {Origin:origin, 'Content-Type':'application/json'};
  async function register(username) {
    const signIn = await fetch(origin + '/api/account/register', {method:'POST', headers:local,
      body:JSON.stringify({username, password:'test camera password'})});
    assert.equal(signIn.status, 201);
    const {account} = await signIn.json();
    assert.equal(account.completed, false);
    const headers = {...local, Cookie:signIn.headers.get('set-cookie').split(';')[0], 'X-Rentak-Account':account.id};
    const request = (url, options = {}) => fetch(origin + '/api/camera/laptop', {
      method:'POST', body:JSON.stringify({url}), ...options, headers:{...headers, ...options.headers}
    });
    return {account, request, headers};
  }
  return {origin, register, ...await register('Camera test')};
}

test('a signed-in speaker can stream during setup and disconnect the laptop immediately', {timeout:5000}, async t => {
  const {request} = await setup(t);
  const jpeg = Buffer.from([255,216,255,217]);
  const frame = Buffer.concat([Buffer.from('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: 4\r\n\r\n'), jpeg, Buffer.from('\r\n')]);
  const disconnected = Promise.withResolvers();
  const laptop = await listen(t, createServer((req, res) => {
    assert.equal(req.url, streamPath);
    assert.equal(req.method, 'GET');
    for (const header of ['cookie', 'authorization', 'origin', 'x-rentak-account']) assert.equal(req.headers[header], undefined);
    res.on('close', disconnected.resolve);
    res.writeHead(200, {'Content-Type':type, 'Set-Cookie':'laptop=private'});
    res.write(frame);
  }));
  const abort = new AbortController();
  const reply = await request(laptop + streamPath, {signal:abort.signal, headers:{Authorization:'Bearer local-only'}});
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get('content-type'), type);
  assert.match(reply.headers.get('cache-control'), /no-store/);
  assert.equal(reply.headers.get('set-cookie'), null);
  const reader = reply.body.getReader();
  const chunks = [];
  let length = 0;
  while (length < frame.length) {
    const {value, done} = await reader.read();
    assert.equal(done, false);
    chunks.push(value);
    length += value.length;
  }
  assert.deepEqual(Buffer.concat(chunks), frame);
  abort.abort();
  await disconnected.promise;
});

test('the camera relay checks origin, active account, method, and the exact laptop link', async t => {
  const {request, headers, origin, account} = await setup(t);
  assert.equal(Object.hasOwn(account, 'configuredLaptopCamera'), false);
  assert.equal((await request(null, {body:'{"configured":true}'})).status, 404);
  let hits = 0;
  const laptop = await listen(t, createServer((_req, res) => { hits++; res.end(); }));
  const good = laptop + streamPath;
  assert.equal((await request(good, {headers:{Origin:'http://unrelated.example'}})).status, 403);
  assert.equal((await request(good, {headers:{Cookie:''}})).status, 401);
  assert.equal((await request(good, {headers:{'X-Rentak-Account':'different'}})).status, 409);
  assert.equal((await fetch(origin + '/api/camera/laptop', {headers})).status, 405);
  assert.equal((await request(good, {headers:{'Content-Type':'text/plain'}})).status, 415);
  assert.equal((await request(good, {body:'{broken'})).status, 400);
  assert.equal((await request('x'.repeat(1100))).status, 413);
  for (const link of [
    good.replace('http:', 'https:'), good.replace('127.0.0.1', 'localhost'),
    good.replace('127.0.0.1', '127.1'), good.replace('127.0.0.1', 'user:pass@127.0.0.1'),
    good.replace('127.0.0.1', '169.254.169.254'), good.replace('127.0.0.1', '8.8.8.8'),
    good.replace('127.0.0.1', '0177.0.0.1'), good.replace('127.0.0.1', '10.1.1.256'),
    good.replace(/:\d+\//, ':65536/'), laptop + '/bad/stream.mjpg', good + '?query', good + '#fragment',
    laptop + '/discard/..' + streamPath, laptop + '/%2e%2e' + streamPath
  ]) assert.equal((await request(link)).status, 400);
  assert.equal(hits, 0);
});

test('only the first account can discover and stream the configured camera, without receiving the link', async t => {
  let connections = 0;
  const jpeg = Buffer.from([255,216,255,217]);
  const frame = Buffer.concat([Buffer.from('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: 4\r\n\r\n'), jpeg, Buffer.from('\r\n')]);
  const laptop = await listen(t, createServer((req, res) => {
    assert.equal(req.url, streamPath);
    connections++;
    res.writeHead(200, {'Content-Type':type});
    res.end(frame);
  }));
  const owner = await setup(t, {laptopCameraUrl:laptop + streamPath});
  const second = await owner.register('Another camera user');
  for (const speaker of [owner, second]) {
    const session = await fetch(owner.origin + '/api/account/session', {headers:speaker.headers});
    const context = await fetch(owner.origin + '/account-context.js', {headers:speaker.headers});
    const sessionAccount = (await session.json()).account;
    const contextAccount = JSON.parse((await context.text()).replace(/^globalThis\.rentakAccount = |;$/g, ''));
    for (const view of [speaker.account, sessionAccount, contextAccount]) {
      assert.equal(view.configuredLaptopCamera, speaker === owner ? true : undefined);
      assert.ok(!JSON.stringify(view).includes(laptop));
      assert.ok(!JSON.stringify(view).includes(streamPath));
    }
  }
  const configured = {body:JSON.stringify({configured:true})};
  assert.equal((await second.request(null, configured)).status, 404);
  assert.equal((await second.request(null, {...configured, headers:{'X-Rentak-Account':owner.account.id}})).status, 409);
  for (const body of [{}, {url:null}, {configured:false}, {configured:true, url:laptop + streamPath}, {configured:true, url:null}])
    assert.equal((await owner.request(null, {body:JSON.stringify(body)})).status, 400);
  assert.equal(connections, 0);
  const stream = await owner.request(null, configured);
  assert.equal(stream.status, 200);
  assert.deepEqual(Buffer.from(await stream.arrayBuffer()), frame);
  assert.equal(connections, 1);
});

test('the bridge reports upstream failures without following redirects or relaying response bodies', async t => {
  const {request} = await setup(t);
  let status, hits = 0;
  const laptop = await listen(t, createServer((_req, res) => {
    hits++;
    res.writeHead(status, {'Content-Type':'text/html', Location:laptop + streamPath});
    res.end('private upstream diagnostic');
  }));
  for (const [upstreamStatus, expectedStatus, code] of [
    [404,404,'camera_link_expired'], [409,409,'camera_busy'], [503,503,'camera_unavailable'],
    [302,502,'camera_response'], [200,502,'camera_format']
  ]) {
    status = upstreamStatus;
    const reply = await request(laptop + streamPath);
    assert.equal(reply.status, expectedStatus);
    const json = await reply.json();
    assert.equal(json.code, code);
    assert.doesNotMatch(json.error, /private upstream diagnostic/);
  }
  assert.equal(hits, 5);
});

test('disconnecting while the laptop is still opening its camera releases the upstream request', {timeout:5000}, async t => {
  const {request} = await setup(t);
  const opening = Promise.withResolvers(), closed = Promise.withResolvers();
  const laptop = await listen(t, createServer((_req, res) => { res.on('close', closed.resolve); opening.resolve(); }));
  const abort = new AbortController();
  const connecting = request(laptop + streamPath, {signal:abort.signal});
  await opening.promise;
  abort.abort();
  await assert.rejects(connecting, {name:'AbortError'});
  await closed.promise;
});

test('logging out ends a stream left open by another tab', {timeout:10_000}, async t => {
  const {origin, request, headers} = await setup(t);
  const closed = Promise.withResolvers();
  const laptop = await listen(t, createServer((_req, res) => {
    res.on('close', closed.resolve);
    res.writeHead(200, {'Content-Type':type});
    res.flushHeaders();
  }));
  const reply = await request(laptop + streamPath);
  assert.equal(reply.status, 200);
  const logout = await fetch(origin + '/api/account/logout', {method:'POST', headers});
  assert.equal(logout.status, 200);
  await closed.promise;
  await assert.rejects(reply.arrayBuffer());
});
