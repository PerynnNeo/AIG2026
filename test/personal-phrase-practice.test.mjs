import test from "node:test";
import assert from "node:assert/strict";
import {testPersonalPhrase} from "../public/onboarding-personal.js";
import {calibrationFromFrames} from "../public/onboarding-capture.js";
import {syntheticMouthFrames} from "./fixtures/mouth-frames.mjs";

test("the declared test intent only scores the independent personal match",()=>{
  const signature=phase=>calibrationFromFrames(syntheticMouthFrames(phase)).signature;
  const text="A little more time";
  const samples=[0,.1].map((phase,index)=>({id:String(index),text,signature:signature(phase)}));
  const phrase={text,samples};
  const fresh=signature(.05);
  const sampleSnapshot=structuredClone(samples);
  assert.deepEqual(testPersonalPhrase(phrase,fresh,"phrase"),{recognised:text,expected:text,correct:true});
  assert.deepEqual(testPersonalPhrase(phrase,fresh,"other"),{recognised:text,expected:null,correct:false});
  const unrelated={...fresh,features:fresh.features.map(value=>-value)};
  assert.deepEqual(testPersonalPhrase(phrase,unrelated,"other"),{recognised:null,expected:null,correct:true});
  assert.deepEqual(testPersonalPhrase(phrase,unrelated,"phrase"),{recognised:null,expected:text,correct:false});
  assert.deepEqual(samples,sampleSnapshot);
});
