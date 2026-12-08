import test from "node:test";
import assert from "node:assert/strict";
import {createWebcamAccess,cameraLabel} from "../public/webcam.js";

const item=(deviceId,label,kind="videoinput")=>({deviceId,label,kind});
const limits={discoveryMs:100,startupMs:800,permissionMs:6000};
const nextTurn=()=>new Promise(resolve=>setImmediate(resolve));
const fail=name=>Promise.reject(new DOMException("Synthetic camera failure",name));
function deferred(){
  let resolve,reject;
  const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});
  return {promise,resolve,reject};
}
function stream(state="live"){
  const track={readyState:state,stops:0,stop(){this.stops++;this.readyState="ended";}};
  return {track,getVideoTracks:()=>[track],getTracks:()=>[track]};
}
class Permission extends EventTarget {
  constructor(state){super();this.state=state;}
  set(state){this.state=state;this.dispatchEvent(new Event("change"));}
}
function platform(inputs,acquire,{permission=new Permission("granted"),enumerate}={}){
  const calls=[];
  const devices={
    enumerateDevices:enumerate||(()=>Promise.resolve(inputs)),
    getUserMedia(constraints){calls.push(constraints);return acquire(calls.length,constraints);}
  };
  return {...createWebcamAccess({devices,permissions:{query:()=>Promise.resolve(permission)},limits}),permission,calls};
}
test("lists only camera devices and prefers RGB or ordinary video over IR, depth and virtual devices",async()=>{
  const active=stream();
  const p=platform([item("ir","Integrated IR Camera"),item("mic","Microphone","audioinput"),
    item("depth","Depth Camera"),item("v","OBS Virtual Camera"),item("cam","Integrated Camera"),item("rgb","Front RGB Camera")],()=>active);
  const list=await p.listCameras();
  assert.deepEqual(list.map(d=>d.deviceId),["rgb","cam","v","ir","depth"]);
  assert.equal(cameraLabel(item("",""),1),"Camera 2");
  assert.equal(await p.openWebcam(),active);
  assert.deepEqual(p.calls[0],{audio:false,video:{deviceId:{exact:"rgb"},width:{ideal:640},height:{ideal:480},frameRate:{ideal:30}}});
  assert.equal(active.track.stops,0);
});
test("explicit camera stays exact when native capture settings are retried",async()=>{
  const active=stream();
  const p=platform([item("a","RGB camera"),item("b","Second camera")],n=>n===1?fail("OverconstrainedError"):active);
  assert.equal(await p.openWebcam({deviceId:"b"}),active);
  assert.equal(p.calls[0].video.deviceId.exact,"b");
  assert.deepEqual(p.calls[1],{audio:false,video:{deviceId:{exact:"b"}}});
  const unavailable=platform([item("a","Other camera")],()=>fail("NotReadableError"));
  await assert.rejects(unavailable.openWebcam({deviceId:"b"}),/selected camera could not start/);
  assert.equal(unavailable.calls.length,2);
});
test("automatic busy-camera recovery uses native mode, then one other real camera only",async()=>{
  const active=stream(),status=[];
  const p=platform([item("ir","IR Camera"),item("v","Virtual Camera"),item("a","Webcam"),item("b","USB Webcam"),item("c","Third Webcam")],
    n=>n<3?fail("NotReadableError"):active);
  assert.equal(await p.openWebcam({onStatus:s=>status.push(s)}),active);
  assert.deepEqual(p.calls.map(c=>c.video.deviceId.exact),["a","a","b"]);
  assert.deepEqual(p.calls[2].video,{deviceId:{exact:"b"}});
  assert.match(status.at(-1),/USB Webcam/);
  const none=platform([item("a","Webcam"),item("v","Virtual Camera"),item("ir","IR Camera")],()=>fail("NotReadableError"));
  await assert.rejects(none.openWebcam(),/Windows Camera app/);
  assert.equal(none.calls.length,2);
});
test("one initial permission decision can reveal the correct physical native device",async()=>{
  let lists=0;
  const active=stream(),permission=new Permission("prompt");
  const p=platform([],n=>{permission.set("granted");return n===1?fail("NotReadableError"):active;},
    {permission,enumerate:()=>Promise.resolve(++lists===1?[item("","")]:[item("ir","IR Camera"),item("a","RGB Camera")])});
  assert.equal(await p.openWebcam(),active);
  assert.equal(p.calls[0].video.deviceId,undefined);
  assert.deepEqual(p.calls[1].video,{deviceId:{exact:"a"}});
});
test("a successful anonymous default IR or virtual stream yields to newly revealed RGB, even with a blank track label",async()=>{
  for(const label of ["Integrated IR Camera","OBS Virtual Camera",""]){
    let lists=0;
    const defaultStream=stream(),rgb=stream(),status=[];
    defaultStream.track.label=label;
    defaultStream.track.getSettings=()=>({deviceId:"default-id"});
    rgb.track.label="Integrated RGB Camera";
    rgb.track.getSettings=()=>({deviceId:"color-id"});
    const p=platform([],n=>{
      if(n===1)return defaultStream;
      assert.equal(defaultStream.track.stops,1,"free the default sensor before opening RGB");
      return rgb;
    },{enumerate:()=>Promise.resolve(++lists===1?[item("",""),item("","")]:
      [item("default-id",label||"Integrated IR Camera"),item("color-id","Integrated RGB Camera")])});
    assert.equal(await p.openWebcam({onStatus:s=>status.push(s)}),rgb);
    assert.equal(p.calls.length,2);
    assert.deepEqual(p.calls[1],{audio:false,video:{deviceId:{exact:"color-id"}}});
    assert.match(status.at(-1),/Switching to Integrated RGB Camera/);
    assert.equal(rgb.track.stops,0);
  }
});
test("explicitly selected IR is retained, while an unavailable automatic RGB replacement gives recovery steps",async()=>{
  const ir=stream();ir.track.label="Built-in IR Camera";
  ir.track.getSettings=()=>({deviceId:"ir"});
  const inputs=[item("ir","Built-in IR Camera"),item("rgb","RGB Camera")];
  const selected=platform(inputs,()=>ir);
  assert.equal(await selected.openWebcam({deviceId:"ir"}),ir);
  assert.equal(ir.track.stops,0);assert.equal(selected.calls.length,1);
  let lists=0;
  const p=platform([],n=>n===1?ir:fail("NotReadableError"),{
    enumerate:()=>Promise.resolve(++lists===1?[item("","")]:inputs)});
  await assert.rejects(p.openWebcam(),/visible-light camera.*Windows Camera app/);
  assert.equal(ir.track.stops,1);assert.equal(p.calls.length,2);
});
test("cancelling while permitted labels are being refreshed releases the successful default stream",async()=>{
  let lists=0;
  const refresh=deferred(),ir=stream(),controller=new AbortController();
  ir.track.label="Depth Camera";
  const p=platform([],()=>ir,{enumerate:()=>++lists===1?Promise.resolve([item("","")]):refresh.promise});
  const result=assert.rejects(p.openWebcam({signal:controller.signal}),{name:"AbortError"});
  await nextTurn();assert.equal(lists,2);controller.abort();await result;
  assert.equal(ir.track.stops,1);assert.equal(p.calls.length,1);
});
test("pre-blocked camera, active denial and missing device do not retry",async()=>{
  const p=platform([],()=>{throw Error("Permission was already denied");},{permission:new Permission("denied")});
  await assert.rejects(p.openWebcam(),{name:"NotAllowedError"});assert.equal(p.calls.length,0);
  for (const name of ["NotAllowedError","SecurityError","NotFoundError"]){
    const q=platform([item("a","Webcam")],()=>fail(name));
    await assert.rejects(q.openWebcam(),{name:name==="SecurityError"?"NotAllowedError":name});
    assert.equal(q.calls.length,1);
  }
});
test("a stalled granted request is bounded and its eventual tracks are released after native recovery",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const late=deferred(), abandoned=stream(), chosen=stream();
  const p=platform([item("a","Webcam")],n=>n===1?late.promise:chosen);
  const result=p.openWebcam();
  await nextTurn();assert.equal(p.calls.length,1);
  t.mock.timers.tick(limits.startupMs);await nextTurn();
  assert.equal(await result,chosen);assert.equal(p.calls.length,2);
  late.resolve(abandoned);await nextTurn();
  assert.equal(abandoned.track.stops,1);assert.equal(chosen.track.stops,0);
});
test("a slow first-time permission prompt gets its own budget and is never re-requested on prompt expiry",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const late=deferred(), p=platform([],()=>late.promise,{permission:new Permission("prompt")});
  const result=assert.rejects(p.openWebcam(),error=>error.name==="TimeoutError"&&/prompt/.test(error.message));
  await nextTurn();t.mock.timers.tick(limits.startupMs+20);await nextTurn();
  assert.equal(p.calls.length,1);
  t.mock.timers.tick(limits.permissionMs);await result;assert.equal(p.calls.length,1);
  const abandoned=stream();late.resolve(abandoned);await nextTurn();assert.equal(abandoned.track.stops,1);
});
test("grant during the prompt starts a fresh driver timeout; cancelling never retries and stops a late stream",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const pending=deferred(), chosen=stream();
  const p=platform([],n=>n===1?pending.promise:chosen,{permission:new Permission("prompt")});
  const result=p.openWebcam();
  await nextTurn();t.mock.timers.tick(limits.startupMs+100);p.permission.set("granted");
  t.mock.timers.tick(limits.startupMs-1);await nextTurn();assert.equal(p.calls.length,1);
  t.mock.timers.tick(1);await nextTurn();assert.equal(await result,chosen);
  assert.equal(p.calls[1].video,true);
  const abandoned=stream();pending.resolve(abandoned);await nextTurn();assert.equal(abandoned.track.stops,1);
  const qPending=deferred(),q=platform([],()=>qPending.promise);
  const controller=new AbortController(), cancelled=assert.rejects(q.openWebcam({signal:controller.signal}),{name:"AbortError"});
  await nextTurn();controller.abort();await cancelled;
  const stopped=stream();qPending.resolve(stopped);await nextTurn();
  assert.equal(stopped.track.stops,1);assert.equal(q.calls.length,1);
});
test("cancellation during discovery never opens a device, and a dead returned stream is stopped before retry",async()=>{
  const pending=deferred(),controller=new AbortController();
  const p=platform([],()=>{throw Error("Unexpected open");},{enumerate:()=>pending.promise});
  const result=assert.rejects(p.openWebcam({signal:controller.signal}),{name:"AbortError"});
  controller.abort();await result;assert.equal(p.calls.length,0);
  const dead=stream("ended"),active=stream(),q=platform([],n=>n===1?dead:active);
  assert.equal(await q.openWebcam(),active);assert.equal(dead.track.stops,1);
});
