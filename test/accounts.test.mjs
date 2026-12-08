import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRentakServer } from '../server.mjs';
import { ONBOARDING_STEPS } from '../public/onboarding-plan.js';

const password='a local fixture password';
const signature = n => ({version:1,span:15+n,strength:390,features:Array.from({length:288},(_,i)=>i%2?-27:25)});
async function fixture(t) {
  const stateDir = await mkdtemp(path.join(tmpdir(),'rentak-onboarding-'));
  let server, port, origin;
  async function start() {
    server=createRentakServer({stateDir, apiKey:'fixture', defaultVoice:'local_owner_voice',
      fetchImpl:()=>{throw Error('Unexpected provider traffic');}});
    server.listen(port || 0,'127.0.0.1'); await once(server,'listening');
    port=server.address().port;origin='http://127.0.0.1:'+port;
  }
  async function stop() {
    const closed=once(server,'close');
    server.close();server.closeAllConnections();await closed;
  }
  await start();
  t.after(async()=>{await stop();await rm(stateDir,{recursive:true,force:true});});
  function request(url, session={}, method='GET', data, headers={}) {
    return fetch(origin+url,{method,redirect:'manual',headers:{
      Connection:'close',
      ...(session.cookie&&{Cookie:session.cookie}), ...(session.id&&{'X-Rentak-Account':session.id}),
      ...(method!=='GET'&&{Origin:origin}), ...(data!==undefined&&{'Content-Type':'application/json'}), ...headers
    },body:data===undefined?undefined:JSON.stringify(data)});
  }
  async function signIn(username,route='register') {
    const response=await request('/api/account/'+route,{},'POST',{username,password});
    assert.equal(response.status,route==='register'?201:200);
    const account=(await response.json()).account;
    return {id:account.id,cookie:response.headers.get('set-cookie').split(';')[0]};
  }
  return {origin,request,signIn,restart:async()=>{await stop();await start();}};
}

test('direct app pages and private APIs follow account setup, log out and the active speaker',async t=>{
  const {request,signIn}=await fixture(t);
  for(const page of ['/','/LiVe.HtMl','/audience.html','/sentence.html','/communication.html','/wearable.html']){
    const response=await request(page);
    assert.equal(response.status,302);
    assert.match(response.headers.get('location'),/^\/onboarding\.html\?next=%2F/);
    assert.equal(response.headers.get('cache-control'),'no-store');
  }
  assert.equal((await request('/api/reader/status')).status,401);
  assert.equal((await request('/api/voice/status')).status,401);
  assert.deepEqual(await (await request('/api/account/session')).json(),{account:null});
  const alice=await signIn('Alice');
  assert.equal((await request('/live.html',alice)).status,302);
  assert.equal((await request('/api/reader/status',alice)).status,200);
  assert.equal((await request('/api/voice/status',alice)).status,403);
  assert.equal((await request('/api/account/typing',alice,'POST',undefined,{Origin:'https://unrelated.example'})).status,403);
  assert.equal((await request('/api/account/typing',alice,'POST',undefined,{'X-Rentak-Account':''})).status,409);
  assert.equal((await request('/api/account/typing',alice,'POST')).status,200);
  const livePage=await request('/live.html',alice);
  assert.equal(livePage.status,200);
  assert.match(await livePage.text(),/Live/);
  assert.equal((await (await request('/api/voice/status',alice)).json()).source,'configured');
  const context=await request('/account-context.js',alice);
  assert.equal(context.headers.get('cross-origin-resource-policy'),'same-origin');
  assert.match(await context.text(),/Alice/);
  const eve=await signIn('Speaker two');
  await request('/api/account/typing',eve,'POST');
  assert.equal((await (await request('/api/voice/status',eve)).json()).source,'none');
  assert.equal((await request('/api/voice/speak',eve,'POST',{text:'fixture'})).status,409);
  assert.equal((await request('/api/account/calibration',{...eve,id:alice.id})).status,409);
  assert.equal((await request('/api/account/logout',{...eve,id:alice.id},'POST')).status,409);
  assert.equal((await request('/api/account/logout',alice,'POST')).status,200);
  assert.equal((await request('/api/account/calibration',alice)).status,401);
  assert.equal((await request('/live.html',alice)).status,302);
  assert.deepEqual(await (await request('/api/account/session',alice)).json(),{account:null});
  assert.equal((await request('/api/account/login',{},'POST',{username:'Alice',password:'incorrect password'})).status,401);
  assert.equal((await request('/api/account/register',{},'POST',{username:'ALICE',password})).status,409);
});

test('confirmed takes survive restart, isolate speakers, enforce order and complete the plan exactly once',async t=>{
  const {request,signIn,restart}=await fixture(t);
  const alice=await signIn('First speaker'),bob=await signIn('Second speaker');
  const post=(step,n,who=alice)=>request('/api/account/calibration',who,'POST',{stepId:ONBOARDING_STEPS[step].id,confirmed:true,signature:signature(n)});
  assert.equal((await post(4,4)).status,409);
  assert.equal((await request('/api/account/calibration',alice,'POST',{stepId:ONBOARDING_STEPS[0].id,confirmed:false,signature:signature(0)})).status,400);
  const both=await Promise.all([post(0,0),post(0,0)]);
  for(const res of both)assert.equal((await res.json()).account.completedSteps,1);
  assert.equal((await post(0,5)).status,409);
  assert.equal((await post(1,0)).status,400);
  assert.deepEqual((await (await request('/api/account/calibration',bob)).json()).samples,[]);
  await restart();
  let saved=await (await request('/api/account/calibration',alice)).json();
  assert.equal(saved.account.completed,false);
  assert.deepEqual(saved.samples,[{id:ONBOARDING_STEPS[0].id,text:ONBOARDING_STEPS[0].text,signature:signature(0)}]);
  for(let i=1;i<ONBOARDING_STEPS.length;i++)assert.equal((await post(i,i)).status,200);
  saved=await (await request('/api/account/calibration',alice)).json();
  assert.equal(saved.account.completed,true);
  assert.equal(saved.account.mode,'calibrated');
  assert.equal(saved.samples.length,18);
  assert.equal(new Set(saved.samples.map(s=>s.text)).size,9);
  const again=await signIn('FIRST SPEAKER','login');
  assert.equal(again.id,alice.id);
  assert.deepEqual((await (await request('/api/account/calibration',again)).json()).samples,saved.samples);
  assert.equal((await request('/api/account/calibration/'+ONBOARDING_STEPS[3].id,alice,'DELETE')).status,200);
  assert.equal((await (await request('/api/account/calibration',again)).json()).samples.length,17);
  const cleared=await (await request('/api/account/calibration',alice,'DELETE')).json();
  assert.equal(cleared.account.mode,'typing');
  assert.equal(cleared.account.completedSteps,0);
  assert.deepEqual((await (await request('/api/account/calibration',again)).json()).samples,[]);
  assert.equal((await post(0,2,again)).status,200);
});

test('logging out while a take is arriving cancels its save',async t=>{
  const {origin,request,signIn}=await fixture(t);
  const owner=await signIn('Speaker');
  const body=JSON.stringify({stepId:ONBOARDING_STEPS[0].id,confirmed:true,signature:signature(0)});
  const upload=http.request(origin+'/api/account/calibration',{method:'POST',headers:{
    Origin:origin,Cookie:owner.cookie,'X-Rentak-Account':owner.id,'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)
  }});
  const finished=once(upload,'response');
  upload.write(body.slice(0,30));
  await request('/api/account/logout',owner,'POST');
  const newSession=await signIn('Speaker','login');
  upload.end(body.slice(30));
  const [response]=await finished;response.resume();
  assert.equal(response.statusCode,401);
  assert.deepEqual((await (await request('/api/account/calibration',newSession)).json()).samples,[]);
});
