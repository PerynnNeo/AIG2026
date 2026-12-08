import {SentenceCamera, prepareTracker} from "./sentence-camera.js";
import {SIDE} from "./sentence-signal.js";
import {createMouthSampler, sampledCrops, windowQuality} from "./live-mouth.js";
import {signatureFromPixels, validSignature} from "./live-learning.js";

export function calibrationFromFrames(frames){
  const quality=windowQuality(frames);
  if(!quality.ok)throw Error(quality.reason+" Try this reading again.");
  if(frames.some(f=>f.detailHold))throw Error("Move closer to the camera, then try this reading again.");
  const sample=sampledCrops(frames);
  const signature=sample && signatureFromPixels(sample.pixels,sample.count,SIDE);
  if(!validSignature(signature))throw Error("There wasn't a clear mouth movement to save. Try the reading again.");
  return {signature,duration:frames.at(-1).t-frames[0].t,fps:quality.fps,coverage:quality.coverage};
}

export function createOnboardingCapture({video,onStatus=()=>{},onDisconnect=()=>{}}){
  let generation=0,tracker=null,recording=false;
  const canvas=document.createElement("canvas");
  canvas.width=canvas.height=SIDE;
  const context=canvas.getContext("2d",{willReadFrequently:true});
  const sampler=createMouthSampler(context);
  function clearPixels(){sampler.reset();canvas.width=SIDE;}
  const camera=new SentenceCamera(video,()=>{
    generation++;tracker=null;recording=false;clearPixels();onDisconnect();
  });
  function close(){
    generation++;tracker=null;recording=false;
    camera.release();clearPixels();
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
      tracker=loaded;
    }catch(error){if(turn===generation)close();throw error;}
  }
  async function capture(){
    if(!tracker || !camera.stream)throw Error("Start the camera before recording.");
    if(recording)throw Error("Finish the current reading first.");
    const turn=generation;
    recording=true;
    sampler.reset();
    let frames;
    try{
      frames=await camera.collect(tracker,()=>{},false,(source,w,h,pts,landmarks)=>sampler.read(source,w,h,pts,landmarks));
      if(turn!==generation)throw new DOMException("Reading cancelled.","AbortError");
      return calibrationFromFrames(frames);
    }finally{
      if(frames)frames.length=0;
      if(turn===generation){recording=false;clearPixels();}
    }
  }
  return {open,capture,finish:()=>camera.finish?.(),cancel:()=>camera.abort?.(),close};
}
