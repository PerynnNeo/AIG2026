import test from "node:test";
import assert from "node:assert/strict";
import {alignedCrop,rehearsalSampleRect} from "../public/sentence-signal.js";
import {getPoints,needsDetailReview,readRehearsalFrame} from "../public/sentence-camera.js";

const width=640,height=480,trackingWidth=384,trackingHeight=288;
const points=[[150,100],[210,100],[180,124],[180,151]];
const native=new Uint8Array(width*height);
for(let y=0;y<height;y++)for(let x=0;x<width;x++)native[y*width+x]=(13*x+7*y+(x%3)*71)%256;

test("bounded native patch remains pixel-identical after offline landmarks move",()=>{
  const rect=rehearsalSampleRect(width,height,trackingWidth,trackingHeight,points,points);
  assert.equal(rect.w,rect.sw);
  assert.equal(rect.h,rect.sh);
  const gray=new Uint8Array(rect.w*rect.h);
  for(let y=0;y<rect.h;y++){
    const start=(y+rect.top)*width+rect.left;
    gray.set(native.subarray(start,start+rect.w),y*rect.w);
  }
  const full={gray:native,w:width,h:height,samplePlane:{scaleX:width/trackingWidth,scaleY:height/trackingHeight}};
  const small={gray,w:rect.w,h:rect.h,samplePlane:rect.samplePlane};
  const adjusted=points.map(([x,y])=>[x+3+0.04*(y-120),y-2-0.04*(x-180)]);
  assert.deepEqual(alignedCrop(small,adjusted,points),alignedCrop(full,adjusted,points));
});

test("native crop storage and coordinates are bounded at the image edge",()=>{
  const rect=rehearsalSampleRect(3840,2160,384,216,
    points.map(([x,y])=>[x-160,y-70]),points);
  assert.ok(rect.w<=256&&rect.h<=256);
  assert.equal(rect.left,0);
  assert.ok(rect.top>=0&&rect.left+rect.sw<=3840&&rect.top+rect.sh<=2160);
});

test("a frame without landmarks stays available for offline interpolation",()=>{
  const pixels=Uint8ClampedArray.of(0,0,0,255,255,255,255,255);
  const frame=readRehearsalFrame({width:640,height:480},
    {canvas:{width:2,height:1},getImageData:()=>({data:pixels})},null,null,points);
  assert.deepEqual(frame,{w:2,h:1,gray:Uint8Array.of(0,255)});
});

test("minimum eye spacing depends on source detail and landmarks stay in tracker coordinates",()=>{
  const face={keypoints:[{x:.48,y:.43},{x:.52,y:.43},{x:.5,y:.45},{x:.5,y:.49}]};
  assert.equal(getPoints(face,384,288),null);
  const detected=getPoints(face,384,288,640,480);
  assert.deepEqual(detected[0],[.48*384,.43*288]);
  assert.equal(getPoints(face,160,120,160,120),null);
  assert.equal(getPoints(face,160,120,3840,2160),null);
});

test("newly admitted small faces require verified native detail for automatic voice",()=>{
  const face=[[10,20],[25,20],[17,25],[17,32]];
  assert.equal(needsDetailReview(face,undefined),true);
  assert.equal(needsDetailReview(face,41),true);
  assert.equal(needsDetailReview(face,64),false);
  assert.equal(needsDetailReview(points,75),false);
});
