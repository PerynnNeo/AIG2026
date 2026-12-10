import test from "node:test";
import assert from "node:assert/strict";
import {endpointFrames,createWindowDecoder,needsRivals,makeLiveWorkerPool,wholeClipChoices,matchUntranscribedTake} from "../public/live-vision.js";
import {syntheticMouthFrames} from "./fixtures/mouth-frames.mjs";
import {calibrationFromFrames} from "../public/onboarding-capture.js";
import {createPersonalizer} from "../public/live-learning.js";
import {handleReaderMessage} from "../public/sentence-worker.js";
import {SIDE,VOCAB} from "../public/sentence-signal.js";

const frames=n=>Array.from({length:n},(_,i)=>({t:i/25}));
test("a clean isolated blank decode can suggest a calibrated word; interrupted and unclear takes cannot",()=>{
  const learner=createPersonalizer({storage:null});
  const job={reason:"pause",standalone:true,frames:syntheticMouthFrames(.05)};
  const examples=[0,.1].map((phase,i)=>({id:"water-"+i,text:"Water",
    signature:calibrationFromFrames(syntheticMouthFrames(phase)).signature}));
  const lookup=signature=>learner.suggest(signature);
  assert.equal(matchUntranscribedTake(job,lookup),null);
  learner.setCalibration(examples);
  const fresh=matchUntranscribedTake(job,lookup);
  assert.equal(fresh.personalMatch.text,"Water");
  assert.equal(fresh.personalMatch.agreesWithModel,false);
  assert.equal(fresh.personalMatch.support,2);
  assert.equal(matchUntranscribedTake({...job,standalone:false},lookup),null);
  assert.equal(matchUntranscribedTake({...job,reason:"tracking loss"},lookup),null);
  assert.equal(matchUntranscribedTake({...job,frames:job.frames.map(f=>({...f,detailHold:true}))},lookup),null);
  assert.equal(matchUntranscribedTake({...job,frames:job.frames.map(f=>({...f,multi:true}))},lookup),null);
});
const result={text:"HELLO",hypotheses:[{text:"HELLO",visualLogScore:-1}]};
const evaluated=()=>({result,timing:{queueMs:50,modelMs:830,decodeMs:12,reusedDecode:false}});


test("a slow isolated-word endpoint and its later finalized clip require exactly one evaluation",async()=>{
  const camera=frames(36),motionEnd=.48;
  const endpoint={kind:"endpoint",id:"p1",frames:endpointFrames(camera.slice(0,23),motionEnd)};
  const final={kind:"final",id:"p1",frames:endpointFrames(camera,motionEnd)};
  assert.ok(endpoint.frames.at(-1).t>=motionEnd+.24);
  assert.ok(final.frames.at(-1).t<camera.at(-1).t);
  const decoder=createWindowDecoder();
  let calls=0,complete;
  const running=decoder.run(endpoint,needsRivals(endpoint,false),()=>{
    calls++;return new Promise(resolve=>{complete=()=>resolve(evaluated());});
  });
  // The actual pump holds the final in FIFO while the draft/endpoint worker is busy.
  complete();await running;
  const delivered=await decoder.run(final,needsRivals(final,false),()=>{calls++;return evaluated();});
  assert.equal(calls,1);assert.equal(delivered.timing.reusedDecode,true);
  assert.equal(delivered.timing.modelMs,830);assert.equal(delivered.timing.queueMs,0);
  assert.deepEqual(delivered.result.hypotheses,result.hypotheses);
});

test("resumed motion, different capture content and missing final alternatives require new inference",async()=>{
  const camera=frames(40),decoder=createWindowDecoder();
  const endpoint={kind:"endpoint",id:"p1",frames:endpointFrames(camera,.45)};
  const changed={kind:"final",id:"p1",frames:endpointFrames(camera,.9)};
  let calls=0;const read=()=>{calls++;return evaluated();};
  await decoder.run(endpoint,true,read);
  await decoder.run(changed,true,read);
  assert.equal(calls,2);
  await decoder.run(endpoint,true,read);
  const replacement=endpoint.frames.map(f=>({...f}));
  await decoder.run({kind:"final",id:"p1",frames:replacement},true,read);
  assert.equal(calls,4);
  await decoder.run(endpoint,false,()=>({result:{text:"HELLO"},timing:{}}));
  await decoder.run({...endpoint,kind:"final"},true,read);
  assert.equal(calls,5);
});

test("a reset invalidates late model results and every final requests CTC rivals",async()=>{
  const decoder=createWindowDecoder(),job={id:"p",kind:"endpoint",frames:frames(20)};
  let finish;
  const pending=decoder.run(job,true,()=>new Promise(resolve=>{finish=resolve;}));
  decoder.clear();finish(evaluated());assert.equal(await pending,null);
  const final={...job,kind:"final"};
  assert.equal(needsRivals(final,false),true);
  assert.equal(needsRivals({...final,frames:frames(100)},false),true);
  assert.equal(needsRivals({...final,kind:"draft",frames:frames(100)},false),false);
  assert.equal(needsRivals({...final,frames:frames(100)},true),true);
  assert.equal((await decoder.run(final,true,evaluated)).timing.reusedDecode,false);
});

test("a clean idle worker can be reused until expiry; a discarded worker is never reissued",t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  let created=0,terminated=0;
  const pool=makeLiveWorkerPool(()=>({number:++created,terminate(){terminated++;}}),500);
  const a=pool.acquire();assert.equal(a.reused,false);assert.equal(pool.busy(),true);
  pool.release(a.worker);assert.equal(pool.busy(),false);t.mock.timers.tick(299);
  const b=pool.acquire();assert.equal(b.worker,a.worker);assert.equal(b.reused,true);
  pool.release(b.worker);t.mock.timers.tick(499);assert.equal(terminated,0);
  t.mock.timers.tick(1);assert.equal(terminated,1);
  const c=pool.acquire();pool.discard(c.worker);assert.equal(terminated,2);
  assert.equal(pool.acquire().reused,false);assert.equal(created,3);
});

test("Live prepares without a numerical inference; Rehearsal keeps its explicit model check",async()=>{
  const tokens=Array(VOCAB).fill("X");tokens[1]="▁HELLO";
  let runs=0,inputDisposals=0,outputDisposals=0;
  class Tensor{
    constructor(_kind,_values,dims){this.dims=dims;}
    dispose(){inputDisposals++;}
  }
  const session={async run({video}){
    runs++;
    const n=video.dims[2],scores=new Float32Array(n*VOCAB).fill(-30);
    for(let t=0;t<n;t++)scores[t*VOCAB+(t===5?1:0)]=0;
    return {log_probs:{data:scores,dims:[n,VOCAB],dispose(){outputDisposals++;}}};
  }};
  const runtimeInfo={backend:"wasm",threads:1},load=async()=>({tokens,ort:{Tensor},session,runtimeInfo});
  const outputs=[],post=s=>outputs.push(s);
  await handleReaderMessage({id:1,type:"load",verifyBackend:false},post,load);
  assert.equal(runs,0);assert.deepEqual(outputs.at(-1).value,{runtimeInfo});
  await handleReaderMessage({id:2,type:"load"},post,load);
  assert.equal(runs,1);assert.equal(outputs.at(-1).value,true);
  await handleReaderMessage({id:3,type:"decode",count:25,pixels:new ArrayBuffer(25*SIDE*SIDE),alternatives:true},post,load);
  assert.equal(runs,2);assert.equal(inputDisposals,2);assert.equal(outputDisposals,2);
  const actual=outputs.at(-1).value;assert.equal(actual.text,"HELLO");assert.equal(actual.hypotheses[0].text,"HELLO");
  for(const key of ["normalizeMs","modelMs","decodeMs"])assert.ok(Number.isFinite(actual[key])&&actual[key]>=0);
});

test("whole-clip alternatives include only actual distinct, nonempty, sufficiently close reader outputs",()=>{
  const h=(text,visualLogScore)=>({text,visualLogScore});
  assert.deepEqual(wholeClipChoices({text:"I KNOW",hypotheses:[h("I KNOW",0),h("HELLO",-.2),h("",-.4),
    h("HELLO",-.6),h("�",-1),h("OTHER",-8)]}),["HELLO"]);
});
