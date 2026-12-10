import {MEDIA_ROOT,DETECTOR,FACE_TEMPLATE,MAX_SECONDS,readTemplate,grayPixels,rehearsalSampleRect} from "./sentence-signal.js";
import {openWebcam} from "./webcam.js";
import {startCameraPreview} from "./camera-preview.js";

let resources;
export async function prepareTracker(){
  if(!resources)resources=(async()=>{
    const [mp,response]=await Promise.all([import(MEDIA_ROOT+"/vision_bundle.mjs"),fetch(FACE_TEMPLATE,{credentials:"omit"})]);
    if(!response.ok)throw Error("The mouth alignment template could not download.");
    const data=await response.arrayBuffer();
    const digest=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",data)),b=>b.toString(16).padStart(2,"0")).join("");
    if(digest!=="dbf68b2044171e1160716df7c53e8bbfaa0ee8c61fb41171d04cb6092bb81422")throw Error("The alignment template failed its integrity check.");
    const landmarks=readTemplate(data);
    const fs=await mp.FilesetResolver.forVisionTasks(MEDIA_ROOT+"/wasm");
    const detector=await mp.FaceDetector.createFromOptions(fs,{baseOptions:{modelAssetPath:DETECTOR,delegate:"CPU"},runningMode:"VIDEO",minDetectionConfidence:0.5});
    // Initialize the detector's first inference while the UI still says
    // preparing. Otherwise its startup can consume the speaker's first frames.
    const warmFrame=document.createElement("canvas");
    warmFrame.width=384;warmFrame.height=216;
    try{detector.detectForVideo(warmFrame,0);}
    catch(error){detector.close();throw error;}
    return {detector,landmarks};
  })().catch(e=>{resources=null;throw e;});
  return resources;
}
export function getPoints(face,w,h,sourceWidth=w,sourceHeight=h){
  const p=face?.keypoints?.slice(0,4).map(k=>[k.x*w,k.y*h]);
  if(p?.length!==4||p.flat().some(x=>!Number.isFinite(x)))return null;
  if(p[0][0]>p[1][0])[p[0],p[1]]=[p[1],p[0]];
  const [l,r,,m]=p;
  // A high-resolution original can still have unstable landmarks if the
  // eyes occupy only a few tracker pixels. Apply a floor in both spaces.
  const trackingDistance=Math.hypot(r[0]-l[0],r[1]-l[1]);
  const eyeDistance=Math.hypot((r[0]-l[0])*sourceWidth/w,(r[1]-l[1])*sourceHeight/h);
  if(trackingDistance<12||eyeDistance<18||m[1]<=(l[1]+r[1])/2||
    p.some(([x,y])=>x<0||y<0||x>=w||y>=h))return null;
  return p;
}

export function needsDetailReview(points,sourceCropWidthPx){
  const [[lx,ly],[rx,ry]]=points;
  return Math.hypot(rx-lx,ry-ly)<18 &&
    (!Number.isFinite(sourceCropWidthPx)||sourceCropWidthPx<64);
}

export function readRehearsalFrame(source,trackingContext,detailContext,pts,landmarks){
  const {width:w,height:h}=trackingContext.canvas;
  const width=source.videoWidth||source.width,height=source.videoHeight||source.height;
  if(!pts||(w===width&&h===height)){
    // With no current face, the later interpolator needs the whole frame.
    return {w,h,gray:grayPixels(trackingContext.getImageData(0,0,w,h).data)};
  }
  const rect=rehearsalSampleRect(width,height,w,h,pts,landmarks);
  const detail=detailContext.canvas;
  if(detail.width!==rect.w)detail.width=rect.w;
  if(detail.height!==rect.h)detail.height=rect.h;
  detailContext.drawImage(source,rect.left,rect.top,rect.sw,rect.sh,0,0,rect.w,rect.h);
  return {w:rect.w,h:rect.h,samplePlane:rect.samplePlane,
    gray:grayPixels(detailContext.getImageData(0,0,rect.w,rect.h).data)};
}
let lastTimestamp=-1;
export class SentenceCamera{
  constructor(video,onDisconnect=()=>{}){
    this.video=video;
    this.onDisconnect=onDisconnect;
    this.canvas=document.createElement("canvas");
    this.ctx=this.canvas.getContext("2d",{willReadFrequently:true});
    this.detail=document.createElement("canvas");
    this.detailContext=this.detail.getContext("2d",{willReadFrequently:true});
  }
  async open({deviceId="",highDetail=false,onStatus=()=>{}}={}){
    this.release();
    const request=new AbortController();this.opening=request;
    try {
      const stream=await openWebcam({deviceId,highDetail,signal:request.signal,onStatus});
      if (request.signal.aborted) {
        stream.getTracks().forEach(track=>track.stop());
        throw new DOMException("Camera startup cancelled.","AbortError");
      }
      this.stream=stream;this.video.classList.add("mirror");
      onStatus("Camera connected. Waiting for the first picture…");
      await startCameraPreview(this.video,stream,{signal:request.signal});
      if(request.signal.aborted)throw new DOMException("Camera startup cancelled.","AbortError");
      stream.getVideoTracks()[0].onended=()=>{
        if(this.stream!==stream)return;
        this.release();this.onDisconnect();
      };
    } catch(error) {
      if(this.opening===request)this.release();
      throw error;
    } finally {if(this.opening===request)this.opening=null;}
  }
  release(){
    this.opening?.abort();this.opening=null;
    this.abort?.();this.abort=null;
    if(this.stream){for(const t of this.stream.getTracks()){t.onended=null;t.stop();}this.stream=null;}
    this.video.pause();this.video.srcObject=null;this.video.removeAttribute("src");this.video.load();
    if(this.url){URL.revokeObjectURL(this.url);this.url=null;}
    this.video.classList.remove("mirror");
  }
  async file(file){
    this.release();this.url=URL.createObjectURL(file);
    const v=this.video;
    await new Promise((resolve,reject)=>{
      const done=err=>{clearTimeout(timer);v.onloadedmetadata=null;v.onerror=null;if(this.abort===cancel)this.abort=null;err?reject(err):resolve();};
      const cancel=()=>done(new DOMException("Video load cancelled.","AbortError"));
      this.abort=cancel;
      const timer=setTimeout(()=>done(Error("The browser could not read the video in time.")),12000);
      v.onloadedmetadata=()=>done();
      v.onerror=()=>done(Error("This video format could not be opened. Try MP4 or WebM."));
      v.src=this.url;v.load();
    });
    if(Number.isFinite(v.duration)&&(v.duration>MAX_SECONDS+0.05||v.duration<0.65))throw Error("Choose a single sentence between 0.65 and 12 seconds long.");
    v.currentTime=0;
  }
  trackFrame(tracker){
    const v=this.video;
    const scale=Math.min(1,384/Math.max(v.videoWidth,v.videoHeight));
    const w=Math.round(v.videoWidth*scale),h=Math.round(v.videoHeight*scale);
    if(this.canvas.width!==w)this.canvas.width=w;
    if(this.canvas.height!==h)this.canvas.height=h;
    this.ctx.drawImage(v,0,0,w,h);
    lastTimestamp=Math.max(performance.now(),lastTimestamp+0.1);
    const faces=tracker.detector.detectForVideo(this.canvas,lastTimestamp).detections;
    const pts=faces.length===1?getPoints(faces[0],w,h,v.videoWidth,v.videoHeight):null;
    return {w,h,pts,multi:faces.length>1};
  }
  async collect(tracker,onProgress,fromFile,readSample){
    const v=this.video,frames=[];let id=null,watchdog,wallTimer,t0,tracked=0,previous=-1,finished=false;
    const native=typeof v.requestVideoFrameCallback==="function";
    if(!fromFile&&!this.stream)throw Error("Start the webcam before recording a sentence.");
    return new Promise((resolve,reject)=>{
      const cleanup=()=>{
        clearInterval(watchdog);clearTimeout(wallTimer);
        this.detailContext?.clearRect(0,0,this.detail.width,this.detail.height);
        this.ctx?.clearRect(0,0,this.canvas.width,this.canvas.height);
        if(id!=null)native?v.cancelVideoFrameCallback(id):cancelAnimationFrame(id);
        v.removeEventListener("ended",finish);v.removeEventListener("error",mediaError);
        this.finish=null;this.abort=null;
        if(fromFile)v.pause();
      };
      const settle=err=>{if(finished)return;finished=true;cleanup();err?reject(err):resolve(frames);};
      const finish=()=>settle();
      const mediaError=()=>settle(Error("The video stopped before the sentence was captured."));
      this.finish=finish;this.abort=()=>settle(new DOMException("Capture cancelled.","AbortError"));
      v.addEventListener("ended",finish,{once:true});v.addEventListener("error",mediaError,{once:true});
      let lastFrame=performance.now();
      const schedule=()=>{id=native?v.requestVideoFrameCallback(tick):requestAnimationFrame(now=>tick(now,{mediaTime:v.currentTime}));};
      const tick=(now,meta)=>{
        if(finished)return;
        try{
          const t=meta.mediaTime;
          if(!v.videoWidth||!Number.isFinite(t)||t-previous<1/36){schedule();return;}
          if(t0==null)t0=t;
          if(t-t0>=MAX_SECONDS){
            if(fromFile&&(!Number.isFinite(v.duration)||v.duration>MAX_SECONDS+0.05))settle(Error("Trim the video to a single sentence of up to 12 seconds."));
            else finish();
            return;
          }
          previous=t;lastFrame=performance.now();
          const {w,h,pts,multi}=this.trackFrame(tracker);
          const sample=readSample?readSample(v,w,h,pts,tracker.landmarks):
            readRehearsalFrame(v,this.ctx,this.detailContext,pts,tracker.landmarks);
          frames.push({pts,multi,...sample,t:t-t0});
          if(pts)tracked++;
          if(frames.length===1||frames.length%4===0)onProgress({seconds:t-t0,frames:frames.length,tracked,pts,w,h,multi,sample});
          schedule();
        }catch(e){settle(e);}
      };
      watchdog=setInterval(()=>{if(performance.now()-lastFrame>4500)settle(Error("No new video frames arrived. Keep this tab visible and try again."));},500);
      wallTimer=setTimeout(()=>settle(Error("The video took too long to capture. Try a shorter take.")),fromFile?34000:18000);
      schedule();
      if(fromFile){v.playbackRate=0.7;v.play().catch(settle);}else{v.playbackRate=1;}
    });
  }
}

