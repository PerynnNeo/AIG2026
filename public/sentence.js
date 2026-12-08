import {SentenceCamera,prepareTracker} from "./sentence-camera.js";
import {prepareUtterance,SIDE,FPS} from "./sentence-signal.js";
import {createVoiceEngine} from "./voice-model.js";
import {requestCloudAudio} from "./cloud-audio.js";
import {monoWave} from "./pcm-wave.js";
import {bindCameraPicker} from "./camera-picker.js";

const $=id=>document.getElementById(id);
const refreshCameras=bindCameraPicker($("rehearsal-camera"));
const camera=new SentenceCamera($("video"),()=>{
  ++job;busy=false;preparing=false;cameraOpening=false;
  $("empty-feed").hidden=false;$("capture-note").textContent="Camera off";
  readerStatus("Camera disconnected. Reconnect it or select another camera, then press Start camera.",true);buttons();
});
let readerWorker,readerSeq=0,preparing=false,busy=false,job=0,original="",generating=false;
let reference=null,voiceEngine=null,soundURL=null,refSeq=0,voiceSeq=0,cameraOpening=false;
let cloudRequest=null;
let cameraRequest=0;
const tickets=new Map();
const say=(id,msg,error=false)=>{const el=$(id);el.textContent=msg;el.classList.toggle("error",error);};
const readerStatus=(s,e)=>say("reader-status",s,e);
const voiceStatus=(s,e)=>say("voice-status",s,e);
const detail=e=>e?.message||String(e);
function closeReader(reason){
  readerWorker?.terminate();readerWorker=null;
  for(const row of tickets.values())row.reject(Error(reason));
  tickets.clear();
}
function askReader(type,args={},transfer=[]){
  if(!readerWorker){
    const w=new Worker(new URL("./sentence-worker.js",import.meta.url),{type:"module"});
    w.onmessage=({data})=>{
      const ticket=tickets.get(data.id);if(!ticket)return;
      if(data.type==="progress"){readerStatus(data.message);return;}
      tickets.delete(data.id);if(data.type==="error")ticket.reject(Error(data.message));else ticket.resolve(data.value);
    };
    w.onerror=()=>closeReader("The local sentence worker stopped. Retry in a current desktop Chrome or Edge tab with enough free memory.");
    w.onmessageerror=()=>closeReader("The reader response could not be received. Reload and try again.");
    readerWorker=w;
  }
  return new Promise((resolve,reject)=>{
    const id=++readerSeq;tickets.set(id,{resolve,reject});
    try{readerWorker.postMessage({id,type,...args},transfer);}catch(e){tickets.delete(id);reject(e);}
  });
}
function buttons(){
  const stream=Boolean(camera.stream),recording=Boolean(camera.finish);
  $("camera-on").hidden=stream||busy||cameraOpening;$("camera-on").disabled=preparing;
  $("record").hidden=!stream||busy||cameraOpening;$("record").disabled=preparing;
  $("finish").hidden=!recording||!stream;$("off").hidden=(!stream&&!cameraOpening)||busy;
  $("off").textContent=cameraOpening?"Cancel camera startup":"Turn off camera";
  $("rehearsal-camera").disabled=busy||preparing;
  $("video-file").disabled=busy||preparing||cameraOpening;$("prepare").disabled=busy||preparing||cameraOpening;
  $("cancel-read").hidden=!busy&&!preparing;$("review").readOnly=busy;
  const hasText=Boolean($("review").value.trim());
  $("clone").disabled=!hasText||!reference||!$("voice-consent").checked||generating;
  $("device").disabled=!hasText||generating;$("cancel-voice").hidden=!generating;
  $("cloud-speak").disabled=!hasText||generating;
  $("voice-file").disabled=!$("voice-consent").checked||generating;$("forget").hidden=!reference;
}
function clearAudio(){
  const a=$("audio");a.pause();a.removeAttribute("src");a.load();
  if(soundURL)URL.revokeObjectURL(soundURL);soundURL=null;
  $("save-audio").removeAttribute("href");$("playback").hidden=true;
}
function resetVoiceEngine(){
  cloudRequest?.abort();cloudRequest=null;
  ++voiceSeq;voiceEngine?.dispose();voiceEngine=null;generating=false;
  window.speechSynthesis?.cancel();clearAudio();
}
function updateSource(){
  const txt=$("review").value.trim();
  $("source").textContent=original?(txt===original?"Reader output":"Edited after reading"):(txt?"Typed message":"Awaiting input");
  buttons();
}
$("review").oninput=()=>{if(generating)resetVoiceEngine();else {clearAudio();window.speechSynthesis?.cancel();}updateSource();};
function resetEvidence(){
  for(const id of ["fps","coverage","frames","latency"])$(id).textContent="—";
  $("filmstrip").replaceChildren();$("words").replaceChildren();$("evidence-content").hidden=true;$("evidence-empty").hidden=false;
  $("evidence-source").textContent="Awaiting capture";
  $("actual-test").hidden=true;$("expected").value="";$("wer").textContent="";
}
function displayFrames(take){
  $("fps").textContent=take.fps.toFixed(1)+" fps";$("coverage").textContent=Math.round(take.coverage*100)+"%";
  $("frames").textContent=take.count+" frames";$("evidence-content").hidden=false;$("evidence-empty").hidden=true;
  for(let i=0;i<5;i++){
    const index=Math.round(i*(take.count-1)/4),figure=document.createElement("figure");
    const can=document.createElement("canvas");can.width=SIDE;can.height=SIDE;can.setAttribute("aria-label","Aligned mouth at "+(index/FPS).toFixed(2)+" seconds");
    const ctx=can.getContext("2d"),r=ctx.createImageData(SIDE,SIDE),offset=index*SIDE*SIDE;
    for(let j=0;j<SIDE*SIDE;j++){const v=take.pixels[offset+j],k=j*4;r.data[k]=v;r.data[k+1]=v;r.data[k+2]=v;r.data[k+3]=255;}
    ctx.putImageData(r,0,0);const caption=document.createElement("figcaption");caption.textContent=(index/FPS).toFixed(2)+" s";
    figure.append(can,caption);$("filmstrip").append(figure);
  }
}
function displayWords(words){
  for(const w of words){
    const box=document.createElement("span"),word=document.createElement("strong"),stats=document.createElement("small");
    box.className="word";word.textContent=w.text;stats.textContent=`${w.start.toFixed(2)}–${w.end.toFixed(2)} s · ${(w.score*100).toFixed(0)}%`;
    box.append(word,stats);$("words").append(box);
  }
}
async function prepare(){
  const my=++job;preparing=true;buttons();readerStatus("Preparing the tracker and English reader on this device…");
  try{
    const done=await Promise.allSettled([prepareTracker(),askReader("load")]);
    if(my!==job)return;
    const failed=done.find(r=>r.status==="rejected");if(failed)throw failed.reason;
    readerStatus("Reader and tracker ready. A 25-frame model check passed on this device. Start the camera or choose a video.");
  }catch(e){if(my===job)readerStatus("Setup could not finish. "+detail(e)+" Check the model download connection, then retry.",true);}
  finally{if(my===job){preparing=false;buttons();}}
}
$("prepare").onclick=prepare;
$("cancel-read").onclick=()=>{
  job++;busy=false;preparing=false;camera.release();closeReader("Reader task cancelled.");
  $("empty-feed").hidden=false;$("capture-note").textContent="Camera off";
  readerStatus("Reader task cancelled. You can start a new take.");buttons();
};
$("camera-on").onclick=async()=>{
  const token=++cameraRequest;
  cameraOpening=true;buttons();readerStatus("Opening video-only webcam…");
  try{
    await camera.open({deviceId:$("rehearsal-camera").value,onStatus:msg=>{if(token===cameraRequest)readerStatus(msg);}});
    if(token!==cameraRequest)return;
    $("empty-feed").hidden=true;$("capture-note").textContent="Camera ready";
    readerStatus("Press Record a sentence when you are ready. Keep your face and mouth visible.");
    void refreshCameras();
  }
  catch(e){if(token===cameraRequest&&e.name!=="AbortError")readerStatus(detail(e)+" You can also choose a local video.",true);}
  finally{if(token===cameraRequest){cameraOpening=false;buttons();}}
};
function stopCamera(){
  ++cameraRequest;cameraOpening=false;camera.release();
  $("empty-feed").hidden=false;$("capture-note").textContent="Camera off";buttons();
}
$("off").onclick=()=>{stopCamera();readerStatus("Camera off. You can choose a camera and start again.");};
$("rehearsal-camera").onchange=()=>{stopCamera();readerStatus("Camera selected. Press Start camera to connect.");};
async function capture(file){
  if(busy||preparing)return;
  const my=++job;busy=true;buttons();resetEvidence();
  if(generating)resetVoiceEngine();else{clearAudio();window.speechSynthesis?.cancel();}
  updateSource();
  $("timer").textContent="0.0 s";
  try{
    readerStatus("Preparing the tracker before capture. Wait for the recording indicator.");
    const tracker=await prepareTracker();if(my!==job)return;
    if(file){await camera.file(file);$("empty-feed").hidden=true;}
    if(my!==job)return;
    $("capture-note").textContent=file?"Reading local video":"Recording · mic off";
    readerStatus(file?"Reading the local video with its sound muted.":"Recording now. Mouth your sentence, then press Stop & transcribe.");
    const pending=camera.collect(tracker,m=>{
      $("timer").textContent=m.seconds.toFixed(1)+" s";
      $("capture-note").textContent=(file?"Local video":"Recording")+" · "+(m.pts?"face tracked":"find one face");
    },Boolean(file));
    buttons();
    const frames=await pending;if(my!==job)return;
    $("capture-note").textContent="Capture complete";buttons();
    if(frames.length){
      const secs=frames.at(-1).t-frames[0].t;
      if(secs>0)$("fps").textContent=((frames.length-1)/secs).toFixed(1)+" fps";
      $("coverage").textContent=Math.round(100*frames.filter(f=>f.pts).length/frames.length)+"%";
      $("evidence-source").textContent=file?"Local video":"Webcam";
    }
    readerStatus("Aligning the mouth frames…");
    await new Promise(resolve=>setTimeout(resolve,25));
    const take=prepareUtterance(frames,tracker.landmarks);frames.length=0;displayFrames(take);
    readerStatus("Starting sentence inference…");
    const result=await askReader("decode",{pixels:take.pixels.buffer,count:take.count},[take.pixels.buffer]);
    if(my!==job)return;
    $("latency").textContent=(result.elapsed/1000).toFixed(2)+" s";displayWords(result.words);
    if(!result.text)throw Error("The model emitted no words. Try more even lighting or a shorter sentence.");
    original=result.text;$("original").textContent=original;$("original-box").hidden=false;
    $("review").value=original;updateSource();$("actual-test").hidden=false;
    readerStatus("Sentence decoded. Review the original and edit any mistaken words before speaking.");
  }catch(e){
    if(my===job&&e.name!=="AbortError")readerStatus("Sentence could not be read. "+detail(e),true);
  }finally{
    if(my===job){
      if(file){camera.release();$("empty-feed").hidden=false;}
      $("capture-note").textContent=camera.stream?"Camera ready":"Camera off";
      busy=false;buttons();
    }
  }
}
$("record").onclick=()=>capture(null);
$("finish").onclick=()=>camera.finish?.();
$("video-file").onchange=e=>{const file=e.target.files[0];e.target.value="";if(file)capture(file);};
function forget(){
  ++refSeq;reference=null;resetVoiceEngine();$("voice-file").value="";$("reference-name").textContent="No reference selected";buttons();
}
$("voice-consent").onchange=e=>{if(!e.target.checked){forget();voiceStatus("Voice reference cleared.");}buttons();};
$("forget").onclick=()=>{forget();voiceStatus("Voice reference and generated audio cleared.");};
$("voice-file").onchange=async e=>{
  const f=e.target.files[0];if(!f)return;
  forget();const my=refSeq;let ac;
  try{
    if(f.size>40000000)throw Error("Choose a short recording under 40 MB.");
    ac=new AudioContext();const audio=await ac.decodeAudioData(await f.arrayBuffer());
    if(my!==refSeq||!$("voice-consent").checked)return;
    if(audio.duration<3)throw Error("Choose a clip with 5–10 seconds of clear reference speech.");
    const n=Math.min(audio.length,Math.ceil(15*audio.sampleRate)),mono=new Float32Array(n);
    for(let c=0;c<audio.numberOfChannels;c++){const plane=audio.getChannelData(c);for(let i=0;i<n;i++)mono[i]+=plane[i]/audio.numberOfChannels;}
    reference={samples:mono,rate:audio.sampleRate};$("reference-name").textContent=f.name+" · "+audio.duration.toFixed(1)+" s";
    voiceStatus("Reference ready. Review your sentence, then choose Speak in my voice.");
  }catch(err){if(my===refSeq)voiceStatus("Could not use this voice. "+detail(err),true);}
  finally{if(ac)await ac.close().catch(()=>{});buttons();}
};
function waveURL(data,rate){ return URL.createObjectURL(monoWave(data,rate)); }
$("clone").onclick=async()=>{
  const text=$("review").value.trim();if(!text||!reference||!$("voice-consent").checked||generating)return;
  const my=++voiceSeq;generating=true;clearAudio();window.speechSynthesis?.cancel();buttons();voiceStatus("Starting your local personal voice…");
  try{
    if(!voiceEngine)voiceEngine=createVoiceEngine(msg=>voiceStatus(msg));
    const result=await voiceEngine.synthesize(text,reference.samples,reference.rate);
    if(my!==voiceSeq)return;
    soundURL=waveURL(result.samples,result.sampleRate);$("audio").src=soundURL;$("save-audio").href=soundURL;$("playback").hidden=false;
    voiceStatus("Generated from your reviewed text and voice recording. Use the player to listen again.");
    try{await $("audio").play();}catch{voiceStatus("Your personal voice is ready. Press Play to listen.");}
  }catch(e){if(my===voiceSeq)voiceStatus(detail(e),true);}
  finally{if(my===voiceSeq){generating=false;buttons();}}
};
$("cancel-voice").onclick=()=>{resetVoiceEngine();buttons();voiceStatus("Generation cancelled. Your selected recording is still available.");};
$("cloud-speak").onclick=async()=>{
  const text=$("review").value.trim();
  if(!text||generating)return;
  resetVoiceEngine();
  const attempt=voiceSeq;
  const controller=new AbortController();
  cloudRequest=controller;generating=true;buttons();
  voiceStatus("Preparing the reviewed message with ElevenLabs…");
  let context;
  try{
    const blob=await requestCloudAudio(text,controller.signal);
    if(attempt!==voiceSeq)return;
    context=new AudioContext();
    const audio=await context.decodeAudioData(await blob.arrayBuffer());
    if(attempt!==voiceSeq)return;
    soundURL=waveURL(audio.getChannelData(0),audio.sampleRate);
    $("audio").src=soundURL;$("save-audio").href=soundURL;$("playback").hidden=false;
    voiceStatus("ElevenLabs audio ready. Play it or save the WAV.");
    await $("audio").play().catch(()=>{});
  }catch(error){
    if(attempt===voiceSeq)voiceStatus(detail(error),true);
  }finally{
    if(context)await context.close().catch(()=>{});
    if(attempt===voiceSeq){cloudRequest=null;generating=false;buttons();}
  }
};
const speech=window.speechSynthesis;
speech?.getVoices();
$("device").onclick=()=>{
  if(!speech){voiceStatus("This browser has no device speech service.",true);return;}
  const voices=speech.getVoices().filter(v=>v.localService);
  const voice=voices.find(v=>v.lang.startsWith("en"))||voices[0];
  if(!voice){voiceStatus("No installed device voice is available in this browser.",true);return;}
  clearAudio();speech.cancel();const u=new SpeechSynthesisUtterance($("review").value.trim());u.voice=voice;
  u.onend=()=>voiceStatus("Device voice playback complete.");u.onerror=e=>{if(e.error!=="interrupted"&&e.error!=="canceled")voiceStatus("Device voice could not play. "+e.error,true);};
  voiceStatus("Playing with "+voice.name+" · installed device voice.");speech.speak(u);
};
$("score-test").onclick=()=>{
  const words=s=>(s.toUpperCase().replaceAll("’","'").match(/[\p{L}\p{N}]+(?:'[\p{L}\p{N}]+){0,}/gu)||[]);
  const a=words($("expected").value),b=words(original);if(!a.length){$("wer").textContent="Enter the sentence you actually mouthed.";return;}
  let row=Array.from({length:b.length+1},(_,i)=>i);
  for(let i=0;i<a.length;i++){const next=[i+1];for(let j=0;j<b.length;j++)next.push(Math.min(next[j]+1,row[j+1]+1,row[j]+Number(a[i]!==b[j])));row=next;}
  const errors=row.at(-1);$("wer").textContent=`${errors} word edit${errors===1?"":"s"} / ${a.length} reference word${a.length===1?"":"s"} · ${(errors*100/a.length).toFixed(1)}% word error rate on this take.`;
};
window.addEventListener("pagehide",()=>{job++;stopCamera();closeReader("Session closed.");forget();});
buttons();

