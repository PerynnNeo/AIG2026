import {SentenceCamera, prepareTracker} from "./sentence-camera.js";
import {SIDE} from "./sentence-signal.js";
import {createMouthSampler, sampledCrops, windowQuality} from "./live-mouth.js";
import {signatureFromPixels, validSignature} from "./live-learning.js";

const mouthMissing="No mouth detected. Centre your face and keep your lips in view.";
const multipleFaces="One person at a time. Keep only your face in the circle.";
const unclearMouth="Mouth unclear. Face the light and move a little closer.";

// Occasional missed landmarks are normal. Only announce a sustained problem,
// and clear the warning as soon as a usable mouth crop returns.
export function createTrackingFeedback(announce){
  let candidate="",since=0,shown="";
  function show(message){
    if(shown!==message){shown=message;announce(message);}
  }
  function reset(){candidate="";since=0;show("");}
  function observe({pts,multi,sample},now){
    let message="";
    if(multi)message=multipleFaces;
    else if(!pts)message=mouthMissing;
    else if(!sample?.cut||sample.detailHold)message=unclearMouth;
    if(!message){reset();return;}
    if(candidate!==message){
      candidate=message;since=now;
      show("");
    }
    if(now-since>=450)show(message);
  }
  return {observe,reset};
}

export function calibrationFromFrames(frames){
  if(frames.length>=2 && frames.every(frame=>!frame.pts&&!frame.cut&&!frame.multi&&!frame.multiple)){
    const error=Error(mouthMissing);
    error.name="MouthNotDetectedError";
    throw error;
  }
  const quality=windowQuality(frames);
  if(!quality.ok)throw Error(quality.reason+" Try this reading again.");
  if(frames.some(f=>f.detailHold))throw Error("Move closer to the camera, then try this reading again.");
  const sample=sampledCrops(frames);
  const signature=sample && signatureFromPixels(sample.pixels,sample.count,SIDE);
  if(!validSignature(signature))throw Error("There wasn't a clear mouth movement to save. Try the reading again.");
  return {signature,duration:frames.at(-1).t-frames[0].t,fps:quality.fps,coverage:quality.coverage};
}

export function createOnboardingCapture({video,onStatus=()=>{},onDisconnect=()=>{},onTracking=()=>{}}){
  let generation=0,tracker=null,recording=false,previewTimer;
  const feedback=createTrackingFeedback(onTracking);
  const canvas=document.createElement("canvas");
  canvas.width=canvas.height=SIDE;
  const context=canvas.getContext("2d",{willReadFrequently:true});
  const sampler=createMouthSampler(context);
  function clearPixels(){sampler.reset();canvas.width=SIDE;}
  function stopMonitoring(){
    clearInterval(previewTimer);previewTimer=undefined;
    feedback.reset();
  }
  function monitorPreview(){
    stopMonitoring();
    let lastTime=-1;
    previewTimer=setInterval(()=>{
      if(!tracker||recording||!camera.stream||video.readyState<2||!video.videoWidth||!video.videoHeight||video.currentTime===lastTime)return;
      lastTime=video.currentTime;
      try{
        const frame=camera.trackFrame(tracker);
        const sample=sampler.read(video,frame.w,frame.h,frame.pts,tracker.landmarks);
        feedback.observe({...frame,sample},performance.now());
      }catch{
        // If preview inference stalls, capture still reports its own errors.
        feedback.reset();
      }
    },200);
  }
  const camera=new SentenceCamera(video,()=>{
    generation++;tracker=null;recording=false;stopMonitoring();clearPixels();onDisconnect();
  });
  function close(){
    generation++;tracker=null;recording=false;
    stopMonitoring();camera.release();clearPixels();
  }
  async function open({deviceId=""}={}){
    close();
    const turn=generation;
    try{
      if(!context)throw Error("This browser cannot read camera images.");
      await camera.open({deviceId,highDetail:true,onStatus});
      if(turn!==generation)throw new DOMException("Camera opening cancelled.","AbortError");
      onStatus("Preparing mouth tracking…");
      const loaded=await prepareTracker();
      if(turn!==generation)throw new DOMException("Camera opening cancelled.","AbortError");
      tracker=loaded;monitorPreview();
    }catch(error){if(turn===generation)close();throw error;}
  }
  async function capture(){
    if(!tracker || !camera.stream)throw Error("Start the camera before recording.");
    if(recording)throw Error("Finish the current reading first.");
    const turn=generation;
    recording=true;
    stopMonitoring();sampler.reset();
    let frames;
    try{
      frames=await camera.collect(tracker,frame=>feedback.observe(frame,performance.now()),false,
        (source,w,h,pts,landmarks)=>sampler.read(source,w,h,pts,landmarks));
      if(turn!==generation)throw new DOMException("Reading cancelled.","AbortError");
      feedback.reset();
      return calibrationFromFrames(frames);
    }finally{
      if(frames)frames.length=0;
      if(turn===generation){recording=false;clearPixels();monitorPreview();}
    }
  }
  function cancel(){
    if(!recording)return;
    generation++;recording=false;
    camera.abort?.();clearPixels();monitorPreview();
  }
  return {open,capture,finish:()=>camera.finish?.(),cancel,close};
}
