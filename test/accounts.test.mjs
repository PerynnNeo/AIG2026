import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createRentakServer } from '../server.mjs';
import { ONBOARDING_STEPS, stepsForAccount } from '../public/onboarding-plan.js';
import { calibrationFromFrames } from '../public/onboarding-capture.js';
import { createPersonalizer } from '../public/live-learning.js';
import { syntheticMouthFrames } from './fixtures/mouth-frames.mjs';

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
  return {origin,request,signIn,restart:async(whileStopped)=>{await stop();whileStopped?.(stateDir);await start();}};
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
  assert.equal(saved.samples.length,55);
  assert.equal(new Set(saved.samples.map(s=>s.text)).size,30);
  for(const text of ['Hello','Water','Yes','No','Please','Thanks','Help','Stop','More','Wait','Ready','Finished','I need a break','Please say that again','Where is the toilet?']){
    assert.equal(saved.samples.filter(sample=>sample.text===text).length,2);
  }
  const again=await signIn('FIRST SPEAKER','login');
  assert.equal(again.id,alice.id);
  assert.deepEqual((await (await request('/api/account/calibration',again)).json()).samples,saved.samples);
  assert.equal((await request('/api/account/calibration/'+ONBOARDING_STEPS[3].id,alice,'DELETE')).status,200);
  assert.equal((await (await request('/api/account/calibration',again)).json()).samples.length,54);
  const cleared=await (await request('/api/account/calibration',alice,'DELETE')).json();
  assert.equal(cleared.account.mode,'typing');
  assert.equal(cleared.account.completedSteps,0);
  assert.deepEqual((await (await request('/api/account/calibration',again)).json()).samples,[]);
  assert.equal((await post(0,2,again)).status,200);
});

test('old accounts resume at the same prompt and can add the new words without losing Live access',async t=>{
  const {request,signIn,restart}=await fixture(t);
  const partial=await signIn('Returning speaker'), finished=await signIn('Calibrated speaker');
  const empty=await signIn('Before first take');
  const oldPlan=stepsForAccount({totalSteps:18});
  assert.equal(oldPlan.length,18);
  assert.equal(oldPlan[2].id,'phrase-3-1');
  await restart(dir=>{
    const store=new DatabaseSync(path.join(dir,'accounts','accounts.db'));
    try{
      store.exec('ALTER TABLE accounts DROP COLUMN planVersion');
      for(const [owner,count] of [[partial,2],[finished,18]]){
        store.prepare('UPDATE accounts SET progress=?,mode=? WHERE id=?').run(count,count===18?'calibrated':null,owner.id);
        for(let i=0;i<count;i++){
          store.prepare('INSERT INTO takes VALUES(?,?,?)').run(owner.id,oldPlan[i].id,JSON.stringify(signature(i)));
        }
      }
    }finally{store.close();}
  });
  const endpoint='/api/account/calibration';
  const post=(owner,stepId,n)=>request(endpoint,owner,'POST',{stepId,confirmed:true,signature:signature(n)});
  const partialData=await (await request(endpoint,partial)).json();
  assert.equal(partialData.account.planVersion,1);
  assert.equal((await (await request(endpoint,empty)).json()).account.planVersion,6);
  assert.deepEqual(partialData.samples.map(s=>s.text),['Hello','Water']);
  assert.equal((await post(partial,ONBOARDING_STEPS[2].id,2)).status,409);
  assert.equal((await post(partial,oldPlan[2].id,2)).status,200);
  assert.equal((await request('/live.html',finished)).status,200);
  const finishedData=await (await request(endpoint,finished)).json();
  assert.deepEqual(finishedData.samples.map(s=>s.id),oldPlan.map(s=>s.id));
  const extra=stepsForAccount(finishedData.account).slice(finishedData.account.completedSteps);
  assert.deepEqual(extra.slice(0,8).map(s=>s.text),['Yes','No','Please','Thanks','Yes','No','Please','Thanks']);
  for(const [i,step] of extra.entries())assert.equal((await post(finished,step.id,18+i)).status,200);
  const completed=await (await request(endpoint,finished)).json();
  assert.equal(completed.account.completedSteps,55);
  assert.equal(completed.account.mode,'calibrated');
  const guest=await (await request('/api/account/guest',{},'POST')).json();
  assert.equal(guest.account.planVersion,6);
  assert.equal(stepsForAccount(guest.account)[2].text,'Yes');
});

test('version two readers keep the original 26 prompts in order before extra practice',()=>{
  const previous=stepsForAccount({planVersion:2,totalSteps:26});
  const expanded=stepsForAccount({planVersion:2,totalSteps:38});
  assert.equal(previous.length,26);
  assert.deepEqual(expanded.slice(0,26),previous);
  assert.equal(expanded[26].text,'Help');
  assert.equal(new Set(expanded.map(step=>step.id)).size,38);
});

test('returning readers retain their entire 38-reading sequence before the final twelve',()=>{
  for(const planVersion of [1,2,3]){
    const previous=stepsForAccount({planVersion,totalSteps:38});
    const expanded=stepsForAccount({planVersion,totalSteps:50});
    assert.equal(previous.length,38);
    assert.deepEqual(expanded.slice(0,38),previous);
    assert.equal(expanded[38].text,'Wait');
    assert.equal(new Set(expanded.map(step=>step.id)).size,50);
  }
});

test('numbers extend existing plans without relabelling stored readings',()=>{
  for(const planVersion of [1,2,3,4]){
    const previous=stepsForAccount({planVersion,totalSteps:50});
    const updated=stepsForAccount({planVersion});
    assert.deepEqual(updated.slice(0,50),previous);
    assert.deepEqual(updated.slice(50).map(s=>s.text),['One','Two','Three','Four','Five']);
  }
});

test('a fresh take matches two account-backed Water examples after restart',async t=>{
  const {request,signIn,restart}=await fixture(t);
  const account=await signIn('Speaker with examples');
  const other=await signIn('Speaker without examples');
  const endpoint='/api/account/calibration';
  const waterTake=phase=>calibrationFromFrames(syntheticMouthFrames(phase)).signature;
  const fresh=waterTake(0.05);
  const learner=createPersonalizer({storage:null});
  async function loadExamples(speaker){
    const response=await request(endpoint,speaker);
    assert.equal(response.status,200);
    const {samples}=await response.json();
    learner.setCalibration(samples);
    return samples;
  }

  for(const [i,step] of ONBOARDING_STEPS.entries()){
    const isWater=step.text==='Water';
    const savedSignature=isWater ? waterTake(step.round===1?0:0.1) : signature(i);
    if(isWater)assert.notDeepEqual(savedSignature,fresh);
    const response=await request(endpoint,account,'POST',{
      stepId:step.id,confirmed:true,signature:savedSignature
    });
    assert.equal(response.status,200);
    if(isWater && step.round===1){
      await loadExamples(account);
      assert.equal(learner.suggest(fresh),null);
    }
  }
  await restart();
  const samples=await loadExamples(account);
  const water=samples.filter(sample=>sample.text==='Water');
  assert.equal(water.length,2);
  assert.notDeepEqual(water[0].signature,water[1].signature);
  for(const sample of water)assert.deepEqual(Object.keys(sample).sort(),['id','signature','text']);
  const match=learner.suggest(fresh);
  assert.equal(match?.text,'Water');
  assert.equal(match.support,2);
  assert.deepEqual(await loadExamples(other),[]);
  assert.equal(learner.suggest(fresh),null);
  const removed=await request(endpoint+'/'+water[1].id,account,'DELETE');
  assert.equal(removed.status,200);
  await loadExamples(account);
  assert.equal(learner.suggest(fresh),null);
});

test('chosen phrase resumes, stays private and recognises a held-out take without enrolling it',async t=>{
  const {request,signIn,restart}=await fixture(t);
  const owner=await signIn('Personal speaker'), other=await signIn('Other speaker');
  const phraseRoute='/api/account/personal-phrase', takeRoute='/api/account/personal-take';
  const samplesRoute='/api/account/calibration';
  const text='Dry mee pok, please';
  const response=await request(phraseRoute,owner,'POST',{text});
  assert.equal(response.status,200);
  const {phrase}=await response.json();
  assert.equal(phrase.nextTake,1);
  assert.equal((await request(phraseRoute,owner,'POST',{text:'Replace it'})).status,409);
  const post=(session,take,sig)=>request(takeRoute,session,'POST',{phraseId:phrase.id,take,signature:sig,confirmed:true});
  const sig=phase=>calibrationFromFrames(syntheticMouthFrames(phase)).signature;
  const first=sig(0), second=sig(.1), fresh=sig(.05);
  assert.equal((await post(owner,2,second)).status,409);
  assert.equal((await post(other,1,first)).status,409);
  assert.equal((await post(owner,1,first)).status,200);
  assert.equal((await post(owner,1,first)).status,200);
  assert.equal((await post(owner,2,first)).status,400);
  await restart();
  const resumed=await (await request(phraseRoute,owner)).json();
  assert.equal(resumed.phrase.text,text);
  assert.equal(resumed.phrase.nextTake,2);
  assert.equal((await post(owner,2,second)).status,200);
  const {account,samples}=await (await request(samplesRoute,owner)).json();
  assert.equal(account.completedSteps,0);
  assert.deepEqual(samples.map(s=>s.text),[text,text]);
  const matcher=createPersonalizer({storage:null});
  matcher.setCalibration(samples);
  assert.equal(matcher.suggest(fresh)?.text,text);
  assert.equal(matcher.suggest(signature(199)),null);
  assert.equal((await (await request(phraseRoute,owner)).json()).phrase.samples.length,2);
  assert.equal((await (await request(phraseRoute,other)).json()).phrase,null);
  assert.deepEqual((await (await request(samplesRoute,other)).json()).samples,[]);
  assert.equal((await request('/api/account/typing',owner,'POST')).status,200);
  assert.equal((await request('/live.html',owner)).status,200);
  await request(samplesRoute+'/'+samples[0].id,owner,'DELETE');
  assert.equal((await (await request(phraseRoute,owner)).json()).phrase.nextTake,1);
  assert.equal((await request(phraseRoute,owner,'DELETE',{phraseId:phrase.id})).status,200);
  assert.deepEqual((await (await request(samplesRoute,owner)).json()).samples,[]);
  const next=await (await request(phraseRoute,owner,'POST',{text:'New phrase'})).json();
  assert.notEqual(next.phrase.id,phrase.id);
  assert.equal((await post(owner,1,first)).status,409);
  await request(samplesRoute,owner,'DELETE');
  assert.equal((await (await request(phraseRoute,owner)).json()).phrase,null);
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
