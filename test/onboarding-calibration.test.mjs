import assert from "node:assert/strict";
import test from "node:test";
import {calibrationFromFrames} from "../public/onboarding-capture.js";
import {createPersonalizer,validSignature} from "../public/live-learning.js";
import {mouthEvidence} from "../public/live-mouth.js";
import {ONBOARDING_STEPS} from "../public/onboarding-plan.js";

function take(phase=0){
  let previous=null;
  return Array.from({length:56},(_,i)=>{
    const time=i/25;
    const cut=new Uint8Array(88*88);
    // Moving dark ellipse on a textured background with small differences
    // between independent trials.
    const cx=44+5*Math.sin(5*time+phase),height=10+5*Math.cos(9*time+phase);
    for(let y=0;y<88;y++)for(let x=0;x<88;x++){
      const oval=((x-cx)/22)**2+((y-44)/height)**2;
      cut[y*88+x]=155+12*Math.cos(x/4)-90*Math.exp(-oval*2);
    }
    const evidence=mouthEvidence(cut,previous);
    previous=cut;
    return {t:time,cut,...evidence};
  });
}

test("two confirmed readings seed the same matcher used by Live, including paragraph clauses",()=>{
  const samples=ONBOARDING_STEPS.filter(p=>p.id.startsWith("paragraph-1-")).map((p,i)=>({
    id:p.id,text:p.text,signature:calibrationFromFrames(take(i*.10)).signature
  }));
  const later=calibrationFromFrames(take(.05));
  assert.ok(validSignature(later.signature));
  assert.deepEqual(Object.keys(later).sort(),["coverage","duration","fps","signature"]);
  const store=new Map();
  const learner=createPersonalizer({storage:{getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v)}});
  learner.setCalibration(samples.slice(0,1));
  assert.equal(learner.suggest(later.signature,"different words"),null);
  learner.setCalibration(samples);
  const match=learner.suggest(later.signature,"different words");
  assert.equal(match.text,samples[0].text);
  assert.equal(match.agreesWithModel,false);
  assert.equal(match.support,2);
  assert.equal(store.size,0,"account-owned signatures are never copied into localStorage");
  assert.ok(learner.examples().every(sample=>sample.source==="calibration"));
  // The same movement labeled differently prevents an automatic suggestion.
  learner.setCalibration([...samples,{id:"other",text:"different",signature:later.signature}]);
  assert.equal(learner.suggest(later.signature),null);
  learner.setCalibration([]);assert.equal(learner.stats().samples,0);
});

test("an identical recording cannot contribute two votes",()=>{
  const samples=take();
  const signature=calibrationFromFrames(samples).signature;
  const learner=createPersonalizer({storage:null});
  learner.setCalibration(["one","two"].map(id=>({id,text:"Hello",signature})));
  assert.equal(learner.stats().samples,1);
  assert.equal(learner.learn("three",signature,"Hello"),false);
  assert.equal(learner.suggest(signature),null);
});

test("static, low-resolution, multiple-face and interrupted takes prompt a retry",()=>{
  const frames=take();
  assert.throws(()=>calibrationFromFrames(frames.map(f=>({...f,cut:frames[0].cut,motion:0}))),/Too little change/);
  assert.throws(()=>calibrationFromFrames(frames.map((f,i)=>({...f,detailHold:i===3}))),/closer/);
  assert.throws(()=>calibrationFromFrames(frames.map((f,i)=>({...f,multi:i===20}))),/More than one face/);
  assert.throws(()=>calibrationFromFrames(frames.filter((_,i)=>i<20||i>35)),/gap/);
});
