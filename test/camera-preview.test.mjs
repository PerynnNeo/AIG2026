import test from "node:test";
import assert from "node:assert/strict";
import {startCameraPreview} from "../public/camera-preview.js";

function fixture() {
  const track=Object.assign(new EventTarget(),{readyState:"live",stops:0,stop(){this.stops++;}});
  const stream={getVideoTracks:()=>[track]};
  const video=Object.assign(new EventTarget(),{readyState:0,videoHeight:0,videoWidth:0,play:async()=>{}});
  const picture=()=>Object.assign(video,{readyState:2,videoHeight:480,videoWidth:640});
  return {track,stream,video,picture};
}

test("camera preview waits for playable pixels and cleans up a native callback",async()=>{
  const {video,stream,picture}=fixture();
  let callback, cancelled=false, resolved=false;
  video.requestVideoFrameCallback=fn=>{callback=fn;return 3;};
  video.cancelVideoFrameCallback=id=>{assert.equal(id,3);cancelled=true;};
  const pending=startCameraPreview(video,stream,{timeoutMs:500}).then(v=>{resolved=true;return v;});
  await Promise.resolve(); assert.equal(resolved,false);
  assert.equal(video.muted,true);assert.equal(video.playsInline,true);assert.equal(video.srcObject,stream);
  picture();video.dispatchEvent(new Event("loadeddata"));
  assert.equal(await pending,video);assert.equal(cancelled,true);
  callback(); // A queued callback after completion is harmless.
});

test("camera startup times out when play or frames stall and leaves tracks for its caller to release",async()=>{
  for(const blocked of ["play","frames"]) {
    const {video,stream,track,picture}=fixture();
    if(blocked==="play"){video.play=()=>new Promise(()=>{});picture();}
    await assert.rejects(startCameraPreview(video,stream,{timeoutMs:12}),err=>err.name==="TimeoutError"&&err.message.includes("preview"));
    assert.equal(track.stops,0);
  }
});

test("cancelling, replacing or disconnecting a preview settles immediately",async()=>{
  for(const action of ["cancel","replace","unplug"]) {
    const {video,stream,track}=fixture(), controller=new AbortController();
    const pending=startCameraPreview(video,stream,{signal:controller.signal,timeoutMs:500});
    if(action==="cancel")controller.abort();
    if(action==="replace"){video.srcObject={};video.dispatchEvent(new Event("loadeddata"));}
    if(action==="unplug"){track.readyState="ended";track.dispatchEvent(new Event("ended"));}
    await assert.rejects(pending,error=>action==="unplug"?/disconnected/.test(error.message):error.name==="AbortError");
  }
});
