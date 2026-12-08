"use strict";
class SilentCamera {
  constructor(canvas,onFrame,onState) {
    this.canvas=canvas;this.draw=canvas.getContext("2d");this.onFrame=onFrame;this.onState=onState;
    this.video=document.createElement("video");this.video.muted=true;this.video.playsInline=true;
    this.crop=document.createElement("canvas");this.crop.width=64;this.crop.height=36;
    this.cropCtx=this.crop.getContext("2d",{willReadFrequently:true});
    this.roi={x:0.5,y:0.63,width:0.29};this.ticket=0;this.stream=null;this.detector=null;this.loading=null;
    this.frameId=0;this.lastTime=-1;this.mode="";this.active=false;this.hint="";
  }
  async loadDetector() {
    if(this.detector)return this.detector;
    if(!this.loading){
      this.loading=(async()=>{
        const root="https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.20";
        const {FilesetResolver,FaceLandmarker}=await import(root+"/vision_bundle.mjs");
        const files=await FilesetResolver.forVisionTasks(root+"/wasm");
        const detector=await FaceLandmarker.createFromOptions(files,{baseOptions:{
          modelAssetPath:"https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task",delegate:"CPU"},
          runningMode:"VIDEO",numFaces:2,outputFaceBlendshapes:false,outputFacialTransformationMatrixes:false});
        this.detector=detector;return detector;
      })().catch(err=>{this.loading=null;throw err;});
    }
    return this.loading;
  }
  async start(mode,deviceId="") {
    this.stop();const token=this.ticket;
    const request=new AbortController();this.opening=request;
    this.onState("Requesting camera access…");
    try{
      const [{openWebcam},{startCameraPreview}]=await Promise.all([import("./webcam.js"),import("./camera-preview.js")]);
      if(token!==this.ticket)return false;
      const stream=await openWebcam({deviceId,signal:request.signal,onStatus:message=>{if(token===this.ticket)this.onState(message);}});
      if(token!==this.ticket){stream.getTracks().forEach(track=>track.stop());return false;}
      this.stream=stream;
      this.onState("Camera connected. Waiting for the first picture…");
      await startCameraPreview(this.video,stream,{signal:request.signal});
      if(token!==this.ticket)return false;
      if(mode==="mesh"){
        this.onState("Loading the face tracker. For offline use, choose Guided mouth crop.");
        let timeout,cancel;
        try{await Promise.race([this.loadDetector(),new Promise((_,reject)=>{
          cancel=()=>reject(new DOMException("Camera startup cancelled.","AbortError"));
          request.signal.addEventListener("abort",cancel,{once:true});
          timeout=setTimeout(()=>reject(Error("The face tracker did not load.")),14000);
        })]);}
        catch(e){throw Error("The face tracker could not load. Choose Guided mouth crop and start the camera again. That mode runs locally without a model download.");}
        finally{clearTimeout(timeout);request.signal.removeEventListener("abort",cancel);}
      }
      if(token!==this.ticket)return false;
      this.mode=mode;this.active=true;this.lastTime=-1;this.hint="";
      const track=stream.getVideoTracks()[0];
      if(track.readyState==="ended")throw Error("Camera disconnected. Reconnect it or select another camera and retry.");
      track.onended=()=>{if(token===this.ticket){this.stop();this.onState("Camera disconnected. Reconnect it and start another take.",true);}};
      this.loop();return true;
    }catch(e){if(token!==this.ticket)return false;this.stop();throw e;}
    finally{if(this.opening===request)this.opening=null;}
  }
  stop(){
    this.ticket++;cancelAnimationFrame(this.frameId);this.active=false;
    this.opening?.abort();this.opening=null;
    if(this.stream){this.stream.getTracks().forEach(t=>{t.onended=null;t.stop();});this.stream=null;}
    this.video.pause();this.video.srcObject=null;this.mode="";this.lastTime=-1;
  }
  box(w,h){
    const bw=Math.min(w*this.roi.width,h*0.94),bh=bw*0.56;
    return {x:SpeechMatch.clamp((1-this.roi.x)*w-bw/2,0,w-bw),y:SpeechMatch.clamp(this.roi.y*h-bh/2,0,h-bh),w:bw,h:bh};
  }
  loop(){
    if(!this.active)return;
    this.frameId=requestAnimationFrame(()=>this.loop());
    const v=this.video;if(v.readyState<2||this.lastTime===v.currentTime)return;
    this.lastTime=v.currentTime;const now=performance.now(),w=v.videoWidth,h=v.videoHeight;
    if(!w||!h)return;
    if(this.canvas.width!==w||this.canvas.height!==h){this.canvas.width=w;this.canvas.height=h;}
    const ctx=this.draw;
    ctx.save();ctx.translate(w,0);ctx.scale(-1,1);ctx.drawImage(v,0,0,w,h);
    let vec=null,reason="";
    try{
      if(this.mode==="mesh"){
        const faces=this.detector.detectForVideo(v,now).faceLandmarks;
        if(faces.length===1){
          const pts=faces[0];vec=SpeechMatch.landmarks(pts,w,h);
          ctx.strokeStyle=vec?"#d3ff6e":"#ffbe93";ctx.lineWidth=Math.max(1.5,w/250);
          for(const ring of [[61,40,37,0,267,270,291,321,314,17,84,91,61],[78,81,13,311,308,402,14,178,78]]){
            ctx.beginPath();ring.forEach((n,i)=>{const p=pts[n];if(i)ctx.lineTo(p.x*w,p.y*h);else ctx.moveTo(p.x*w,p.y*h);});ctx.stroke();
          }
          reason=vec?"Mouth tracked":"Face forward and keep your chin in frame.";
        }else reason=faces.length?"One person at a time, please.":"Bring your face into view.";
      }else{
        const box=this.box(w,h);this.cropCtx.drawImage(v,box.x,box.y,box.w,box.h,0,0,64,36);
        vec=SpeechMatch.patch(this.cropCtx.getImageData(0,0,64,36).data,64,36);
        ctx.strokeStyle=vec?"#d3ff6e":"#ffbe93";ctx.lineWidth=Math.max(2,w/200);
        ctx.strokeRect(box.x,box.y,box.w,box.h);
        reason=vec?"Crop has contrast · keep lips centred":"Too little contrast. Check lighting and mouth position.";
      }
    }catch(e){ctx.restore();this.stop();this.onState("The tracker stopped. Restart the camera or switch to the guided crop.",true);return;}
    ctx.restore();this.onFrame({t:now,v:vec,reason});
  }
}

