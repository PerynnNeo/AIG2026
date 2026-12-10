import test from "node:test";
import assert from "node:assert/strict";
import {mouthEvidence} from "../public/live-mouth.js";
import {SIDE} from "../public/sentence-signal.js";

// The mouth opens independently of the translation and exposure of the face.
function face({height=5,dx=0,dy=0,gain=1,offset=0}={}){
  const pixels=new Uint8ClampedArray(SIDE*SIDE);
  for(let y=0;y<SIDE;y++)for(let x=0;x<SIDE;x++){
    const u=x-dx,v=y-dy;
    const skin=150+11*Math.sin(u/3.5)+8*Math.cos(v/4.5)+6*Math.cos((u-v)/2.7);
    const lip=Math.exp(-(((u-44)/17)**2+((v-44)/height)**2));
    pixels[y*SIDE+x]=gain*(skin-94*lip)+offset;
  }
  return pixels;
}

test("an aligned resting mouth remains still as the image drifts and exposure changes",()=>{
  const baseline=face();
  assert.equal(mouthEvidence(baseline,null).endpointMotion,0);
  assert.ok(mouthEvidence(baseline,baseline).endpointMotion<1e-6);
  for(const transform of [{dx:2,dy:-1,gain:1.08,offset:4},{dx:-1.5,dy:1.5,gain:.93,offset:6}]){
    const shifted=mouthEvidence(face(transform),baseline);
    assert.ok(shifted.motion>=1.65, "raw pixel change should exercise the former movement gate");
    assert.ok(shifted.endpointMotion<1, "whole-face motion should leave the stillness timer running");
    assert.equal(shifted.v[0],shifted.motion,"saved movement signatures keep their original scale");
  }
});

test("local lip deformation during the same camera drift remains detectable",()=>{
  const baseline=face();
  const transform={dx:-1.5,dy:1.5,gain:.93,offset:6};
  const glance=face({...transform,height:6.5});
  const opening=mouthEvidence(glance,baseline),closing=mouthEvidence(baseline,glance);
  assert.ok(opening.endpointMotion>1,"small opening");
  assert.ok(closing.endpointMotion>1,"small closing");
  assert.ok(mouthEvidence(face({...transform,height:10}),baseline).endpointMotion>opening.endpointMotion);
  assert.ok(mouthEvidence(glance,glance).endpointMotion<1e-6, "a held open mouth can come to rest");
});
