import assert from "node:assert/strict";
import test from "node:test";
import {calibrationFromFrames,createTrackingFeedback} from "../public/onboarding-capture.js";
import {createPersonalizer,validSignature} from "../public/live-learning.js";
import {syntheticMouthFrames as take} from "./fixtures/mouth-frames.mjs";
import {ONBOARDING_STEPS} from "../public/onboarding-plan.js";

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

test("framing feedback distinguishes missing mouths, unclear crops and multiple faces on sustained real frames",()=>{
  const messages=[];
  const feedback=createTrackingFeedback(message=>messages.push(message));
  const missing={pts:null,multi:false,sample:{cut:null}};
  const good={pts:[[1,1]],multi:false,sample:{cut:new Uint8Array(1)}};
  feedback.observe(missing,0);
  feedback.observe(good,200);
  assert.deepEqual(messages,[]);
  feedback.observe(missing,300);
  feedback.observe(missing,800);
  feedback.observe(missing,1000);
  assert.equal(messages.length,1);
  assert.match(messages[0],/No mouth detected/);
  feedback.observe({...missing,multi:true},1100);
  assert.equal(messages.at(-1),"");
  feedback.observe({...missing,multi:true},1700);
  assert.match(messages.at(-1),/One person/);
  feedback.observe({...good,sample:{cut:null}},1900);
  feedback.observe({...good,sample:{cut:null}},2400);
  assert.match(messages.at(-1),/Mouth unclear/);
  feedback.observe(good,2500);
  assert.equal(messages.at(-1),"");
  assert.throws(()=>calibrationFromFrames([0,.1,.2].map(t=>({...missing,t}))),/No mouth detected/);
});
