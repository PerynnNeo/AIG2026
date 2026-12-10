import test from "node:test";
import assert from "node:assert/strict";
import {blankReadingEvidence,endpointFrames,createWindowDecoder,needsRivals,makeLiveWorkerPool,wholeClipChoices,timeVisualWindow,joinWindows} from "../public/live-vision.js";
import {mouthEvidence,windowQuality,sampledCrops} from "../public/live-mouth.js";
import {syntheticMouthFrames} from "./fixtures/mouth-frames.mjs";
import {calibrationFromFrames} from "../public/onboarding-capture.js";
import {createPersonalizer,validSignature} from "../public/live-learning.js";
import {handleReaderMessage} from "../public/sentence-worker.js";
import {decodeCTC,FPS,SIDE,VOCAB} from "../public/sentence-signal.js";

const frames=n=>Array.from({length:n},(_,i)=>({t:i/25}));
test("a clean isolated blank decode can suggest a calibrated word; interrupted and unclear takes cannot",()=>{
  const learner=createPersonalizer({storage:null});
  const job={kind:"final",reason:"pause",standalone:true,frames:syntheticMouthFrames(.05),lastMotion:0.8};
  const examples=[0,.1].map((phase,i)=>({id:"water-"+i,text:"Water",
    signature:calibrationFromFrames(syntheticMouthFrames(phase)).signature}));
  const personalMatch=take=>{
    const blank=blankReadingEvidence(take,{text:"",words:[]},windowQuality(take.frames));
    return blank && learner.suggest(blank.signature);
  };
  assert.equal(personalMatch(job),null);
  learner.setCalibration(examples);
  const fresh=personalMatch(job);
  assert.equal(fresh.text,"Water");
  assert.equal(fresh.agreesWithModel,false);
  assert.equal(fresh.support,2);
  assert.equal(personalMatch({...job,standalone:false}),null);
  assert.equal(personalMatch({...job,reason:"tracking loss"}),null);
  assert.equal(personalMatch({...job,frames:job.frames.map(f=>({...f,detailHold:true}))}),null);
  assert.equal(personalMatch({...job,frames:job.frames.map(f=>({...f,multi:true}))}),null);
});
const result={text:"HELLO",hypotheses:[{text:"HELLO",visualLogScore:-1}]};
const evaluated=()=>({result,timing:{queueMs:50,modelMs:830,decodeMs:12,reusedDecode:false}});

test("20 and 25 fps Live windows keep a word emitted on the last model frame",()=>{
  const tokens=new Array(VOCAB).fill("<unk>");
  tokens[1]="▁YES";tokens[2]="▁PLEASE";
  for(const cameraFPS of [20,25]){
    const start=2,cut=new Uint8Array(SIDE*SIDE);
    const frames=Array.from({length:cameraFPS+1},(_,i)=>({t:start+i/cameraFPS,cut}));
    const {count}=sampledCrops(frames);
    const grid=new Float32Array(count*VOCAB).fill(-100);
    for(let i=0;i<count;i++)grid[i*VOCAB+(i===4?1:i===count-1?2:0)]=0;
    const raw=decodeCTC(grid,[count,VOCAB],tokens);
    assert.equal(raw.text,"YES PLEASE");
    const window=timeVisualWindow({...raw,hypotheses:[raw],reviewCandidate:raw,continuousCandidate:raw},start,count);
    for(const path of [window,...window.hypotheses,window.reviewCandidate,window.continuousCandidate]){
      assert.equal(path.words.at(-1).text,"PLEASE");
      assert.equal(path.words.at(-1).start,frames.at(-1).t);
      assert.equal(path.words.at(-1).end,window.gridEnd);
      assert.equal(path.words.length,2);
    }
    const nextStart=start+0.8;
    const next=timeVisualWindow({words:[
      {text:"PLEASE",start:.2,end:.24},{text:"WAIT",start:.52,end:.56}
    ]},nextStart,FPS);
    const joined=joinWindows(window.words,next.words,nextStart,window.gridEnd);
    assert.deepEqual(joined.words.map(w=>w.text),["YES","PLEASE","WAIT"]);
    assert.equal(joined.conflict,false);
  }
});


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
  // Approximate draft rivals are insufficient for exact final ranking,
  // even when the camera frames themselves are identical.
  await decoder.run(endpoint,false,evaluated);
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

test("an attention final reuses only an endpoint with the same decoder and frames",async()=>{
  const job={id:"p1",frames:frames(25)},decoder=createWindowDecoder();
  let calls=0;
  const evaluate=()=>{calls++;return evaluated();};
  await decoder.run({...job,kind:"draft",attention:false},true,evaluate);
  const fresh=await decoder.run({...job,kind:"final",attention:true},true,evaluate);
  assert.equal(calls,2);assert.equal(fresh.timing.reusedDecode,false);
  await decoder.run({...job,kind:"endpoint",attention:true},true,evaluate);
  const reused=await decoder.run({...job,kind:"final",attention:true},true,evaluate);
  assert.equal(calls,3);assert.equal(reused.timing.reusedDecode,true);
  await decoder.run({...job,kind:"endpoint",attention:true},true,evaluate);
  await decoder.run({...job,kind:"final",attention:false},true,evaluate);
  assert.equal(calls,5);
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

test("only a complete, clearly tracked movement with an originally blank final supplies personal evidence",()=>{
  let previous=null;
  const frames=Array.from({length:44},(_,i)=>{
    const t=i/25,cut=new Uint8Array(SIDE*SIDE),height=13+7*Math.sin(8*t);
    for(let y=0;y<SIDE;y++)for(let x=0;x<SIDE;x++){
      cut[y*SIDE+x]=160-105*Math.exp(-(((x-44)/19)**2+((y-44)/height)**2));
    }
    const evidence=mouthEvidence(cut,previous);
    previous=cut;
    return {t,cut,...evidence};
  });
  const job={kind:"final",id:"p3",reason:"pause",standalone:true,frames,
    lastMotion:1.52,onsetWall:90,endpointWall:1610};
  const blank={text:"",words:[],elapsed:17};
  const quality=windowQuality(frames);
  assert.equal(quality.ok,true);
  const evidence=blankReadingEvidence(job,blank,quality);
  assert.ok(validSignature(evidence.signature));
  assert.equal(evidence.end,job.lastMotion);
  assert.equal(evidence.endedAt,job.endpointWall);
  assert.deepEqual(evidence.words,[]);
  assert.equal(evidence.phraseId,job.id);
  assert.ok(blankReadingEvidence({...job,reason:"manual"},blank,quality));
  for(const change of [{cap:true},{standalone:false},{kind:"draft"},{kind:"endpoint"},
    {reason:"tracking loss"},{reason:"camera gap"},{reason:"session end"},{reason:"capacity"}]){
    assert.equal(blankReadingEvidence({...job,...change},blank,quality),null);
  }
  for(const reading of [{...blank,text:"yes"},{...blank,rawText:"yes"},
    {...blank,words:[{text:"yes",start:10,end:11}]},{...blank,reviewCandidate:{text:"yes"}}]){
    assert.equal(blankReadingEvidence(job,reading,quality),null);
  }
  for(const bad of [{detailHold:true},{multi:true},{cut:null}]){
    const changed=frames.map((f,i)=>i===11?{...f,...bad}:f);
    assert.equal(blankReadingEvidence({...job,frames:changed},blank,windowQuality(changed)),null);
  }
  const still=frames.map(f=>({...f,motion:0,cut:frames[0].cut}));
  assert.equal(blankReadingEvidence({...job,frames:still},blank,windowQuality(still)),null);
  // Repeated static crops also fail signature extraction after a spurious motion trigger.
  assert.equal(blankReadingEvidence({...job,frames:still},blank,quality),null);
});
