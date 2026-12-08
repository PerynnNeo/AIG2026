import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {readConversationCorpus,loadConversationCorpus} from '../public/conversation-corpus.js';
import {makePredictor,proposal} from '../public/live-prediction.js';

const bytes = await readFile(new URL('../public/models/conversation-tm1-v1.json',import.meta.url));
const asset = JSON.parse(bytes);
const corpus = readConversationCorpus(asset);
const predict = makePredictor(undefined,[],corpus);
function reading(text,end,rival) {
  const words = text.split(' ').map(text=>({text,score:0.9}));
  const hypotheses = [{words,visualLogScore:-1}];
  if (rival) hypotheses.push({words:rival.split(' ').map(text=>({text})),visualLogScore:-1.1});
  return {words,end,windowStart:0,moving:true,coverage:0.98,fps:25,ageMs:50,motionFresh:true,hypotheses};
}

test('licensed conversational counts offer new continuations beyond the startup vocabulary',()=>{
  assert.equal(asset.license,'CC BY 4.0');
  assert.ok(bytes.length<500000 && corpus.two.size>1000);
  for (const [context,next] of [['just looking','for'],['seems to','be'],['go ahead','and']]) {
    const words=context.split(' ');
    assert.equal(makePredictor()(words).release,null);
    assert.equal(predict(words).release,next);
  }
  const result=proposal(reading('just looking',2),reading('just looking',1),'predictive',predict);
  assert.deepEqual(result.words,['just','looking','for']);
  assert.deepEqual(proposal(reading('just looking',2),reading('just looking',1),'incremental',predict).words,['just','looking']);
});

test('stopping, divergent continuations, unseen surnames and family references abstain',()=>{
  assert.equal(predict(['sounds','good']).ranked[0].word,'<end>');
  assert.equal(predict(['sounds','good']).release,null);
  assert.equal(predict(["i'm",'looking']).release,null);
  assert.equal(predict(['surname','mcavoy']).ranked.length,0);
  assert.equal(predict(['my','mother']).release,null);
  const personal=makePredictor(undefined,['my sister ana','my sister amy'],corpus);
  assert.equal(personal(['my','sister']).release,null);
  for (const [spoken,rival] of [['call doctor chen','call doctor chin'],['call my sister','call my sitter']]) {
    const a=reading(spoken,1,rival), b=reading(spoken,2,rival);
    assert.ok(proposal(b,a,'predictive',personal).words.length < b.words.length);
  }
});

test('pruning carries omitted mass and an optional phrasebook cannot override a corpus gate',()=>{
  const compact = readConversationCorpus({format:1,one:{},two:{'just looking':[100,{for:78,to:3}]}});
  const personalized=makePredictor(undefined,['just looking for lunch','just looking for a coffee'],compact);
  assert.equal(personalized(['just','looking']).ranked[0].rank,79);
  assert.equal(personalized(['just','looking']).release,null);
  assert.equal(compact.two.get('just looking').missing,19);
  assert.throws(()=>readConversationCorpus({format:1,one:{},two:{'bad row':[2,{for:3}]}}),/total/);
});

test('Live fetches the versioned local aggregate once and reuses the pending or completed load',async t=>{
  let calls=0;
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    calls++; assert.equal(url.pathname.split('/').at(-1),'conversation-tm1-v1.json');
    assert.equal(opts.mode,'same-origin'); assert.equal(opts.cache,'force-cache');
    return Response.json(asset);
  });
  const first=loadConversationCorpus();
  assert.equal(loadConversationCorpus(),first);
  const table=await first;
  assert.equal((await loadConversationCorpus()).two,table.two); assert.equal(calls,1);
});
