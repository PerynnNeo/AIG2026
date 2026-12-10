import {getPoints, prepareTracker} from "./sentence-camera.js";
import {FPS, SIDE} from "./sentence-signal.js";
import {createMouthSampler, sampledCrops, windowQuality, LONG_GAP, MIN_DURATION} from "./live-mouth.js";
export {mouthEvidence} from "./live-mouth.js";
import {signatureFromPixels, validSignature} from "./live-learning.js";
import {reviewFinalAlternatives,ownedReview} from "./live-final-review.js";
import {openWebcam} from "./webcam.js";
import {startCameraPreview} from "./camera-preview.js";

const CONTEXT = 4.25, OVERLAP = 1.28, PREROLL = 0.38;
const DEFAULT_PHRASE_PAUSE = 0.75, FIRST_DRAFT = 0.48, DRAFT_INTERVAL = 0.12;
const FIRST_LOOK = 0.28;
const QUEUE_LIMIT = 4;
const END_CONTEXT = 0.24, STALE_MS = 6000;
const FEATURES = ["central motion", "central contrast", "dark mass", "horizontal spread", "vertical spread", "vertical centre"];
const clamp = (x,a,b) => Math.max(a,Math.min(b,x));
const center = word => (word.start+word.end)/2;
const normalized = word => word.text.toLowerCase().replace(/[^\p{L}\p{N}']/gu,"");
const textOf = words => words.map(w=>w.text).join(" ");

// A short word can be inferred while the endpoint timer is still listening for
// resumed motion. Keep a reproducible right boundary: a later final uses these
// exact same inputs only if the speaker added no new movement.
export function endpointFrames(frames,lastMotion){
  if(!frames.length)return [];
  const target=Math.max(frames[0].t+MIN_DURATION+1/FPS,lastMotion+END_CONTEXT);
  const end=frames.findIndex(f=>f.t>=target);
  return end<0?frames:frames.slice(0,end+1);
}
export function exactDecode(entry,job,alternatives){
  return !!entry && entry.id===job.id && (!alternatives||entry.alternatives) &&
    Boolean(entry.attention)===Boolean(job.attention) &&
    entry.frames.length===job.frames.length && entry.frames.every((f,i)=>f===job.frames[i]);
}
// Jobs arrive serially from the worker pump. Only the last completed
// speculative window can satisfy a final. Returning that value consumes it.
export function createWindowDecoder(){
  let previous=null, generation=0;
  return {
    clear(){generation++;previous=null;},
    async run(job,alternatives,evaluate){
      if(job.kind==="final"&&exactDecode(previous,job,alternatives)){
        const saved=previous.value;previous=null;
        return {...saved,timing:{...saved.timing,queueMs:0,reusedDecode:true}};
      }
      const token=generation;
      const value=await evaluate();
      if(token!==generation||!value)return null;
      previous=job.kind==="final"?null:{id:job.id,frames:job.frames,attention:job.attention,
        alternatives:alternatives && !!value.result.hypotheses?.length,value};
      return value;
    }
  };
}
export function needsRivals(job,requested){
  return requested || job.kind!=="draft";
}
export function wholeClipChoices(result){
  const candidates=(result.hypotheses||[]).filter(h=>Number.isFinite(h.visualLogScore)).sort((a,b)=>b.visualLogScore-a.visualLogScore);
  if(!candidates.length)return [];
  const raw=(result.text||"").trim(),limit=candidates[0].visualLogScore-Math.log(10);
  return [...new Set(candidates.filter(h=>h.visualLogScore>=limit).map(h=>h.text?.trim())
    .filter(s=>s&&s!==raw&&!s.includes("�")))].slice(0,3);
}
export function makeLiveWorkerPool(create,idleMs=120000){
  let idle=null,timer=null;
  const active=new Set();
  function clear(){
    clearTimeout(timer);timer=null;
    if(idle){idle.terminate();idle=null;}
  }
  function acquire(){
    const reused=!!idle, worker=idle||create();
    clearTimeout(timer);timer=null;idle=null;
    active.add(worker);
    return {worker,reused};
  }
  function release(worker){
    active.delete(worker);clear();idle=worker;worker.onmessage=null;
    worker.onerror=()=>{if(idle===worker)clear();};
    timer=setTimeout(clear,idleMs);
  }
  function discard(worker){active.delete(worker);worker.terminate();}
  return {acquire,release,discard,clear,busy:()=>active.size>0};
}
const liveWorkers=makeLiveWorkerPool(()=>new Worker(new URL("./sentence-worker.js",import.meta.url),{type:"module"}));
let preparingLive=null;
export function prepareLiveReader({onStatus=()=>{},signal}={}){
  if(signal?.aborted)return Promise.reject(new DOMException("Preparation cancelled.","AbortError"));
  if(preparingLive)return preparingLive;
  if(liveWorkers.busy())return Promise.reject(Error("The visual reader is already in use."));
  const started=performance.now(),{worker}=liveWorkers.acquire();
  let rejectLoad;
  const loading=new Promise((resolve,reject)=>{
    rejectLoad=reject;
    worker.onmessage=({data})=>{
      if(data.id!==1)return;
      if(data.type==="progress")onStatus(data.message);
      else if(data.type==="error")reject(Error(data.message||"Could not prepare the reader."));
      else if(data.type==="result")resolve(data.value);
    };
    worker.onerror=e=>reject(Error(e.message||"The visual reader worker stopped."));
    worker.postMessage({id:1,type:"load",verifyBackend:false});
  });
  let cancel;
  const cancelled=new Promise((_,reject)=>{cancel=()=>reject(new DOMException("Preparation cancelled.","AbortError"));});
  signal?.addEventListener("abort",cancel,{once:true});
  window.addEventListener("pagehide",cancel,{once:true});
  preparingLive=Promise.race([Promise.all([loading,prepareTracker()]),cancelled]).then(([model])=>{
    liveWorkers.release(worker);return {runtimeInfo:model?.runtimeInfo||null,prepareMs:performance.now()-started};
  },error=>{liveWorkers.discard(worker);rejectLoad(error);throw error;}).finally(()=>{
    signal?.removeEventListener("abort",cancel);window.removeEventListener("pagehide",cancel);preparingLive=null;
  });
  return preparingLive;
}
if(typeof window!=="undefined")window.addEventListener("pagehide",liveWorkers.clear);

function unionFrames(left,right){
  if(!left?.length)return right;
  const byTime=new Map(left.map(f=>[f.t,f]));for(const f of right)byTime.set(f.t,f);
  return [...byTime.values()].sort((a,b)=>a.t-b.t);
}
function sameEvent(a,b){
  if(!normalized(a)||normalized(a)!==normalized(b))return false;
  const both=Math.max(0,Math.min(a.end,b.end)-Math.max(a.start,b.start));
  return both>=0.35*Math.min(a.end-a.start,b.end-b.start) || Math.abs(center(a)-center(b))<=0.095;
}
function matchTolerance(a,b){
  return normalized(a)===normalized(b) && normalized(a)!=="" && (sameEvent(a,b)||Math.abs(center(a)-center(b))<=0.26);
}
// Reconcile CTC hypotheses using one-to-one temporal matches, including repeated words.
export function joinWindows(previous,current,from,to){
  const earlier=previous.filter(w=>w.end<=from-0.015),left=previous.filter(w=>w.end>from-0.015);
  const right=current.filter(w=>w.start<to+0.015),later=current.filter(w=>w.start>=to+0.015);
  if(!left.length)return {words:[...earlier,...right,...later],conflict:false};
  if(!right.length)return {words:[...earlier,...left,...later],conflict:false};
  const n=left.length,m=right.length;
  const scores=Array.from({length:n+1},()=>new Float64Array(m+1)),moves=Array.from({length:n+1},()=>new Uint8Array(m+1));
  for(let i=1;i<=n;i++)for(let j=1;j<=m;j++){
    const a=left[i-1],b=right[j-1];let score=scores[i-1][j],move=1;
    if(scores[i][j-1]>score){score=scores[i][j-1];move=2;}
    if(matchTolerance(a,b)){
      const matched=scores[i-1][j-1]+2-Math.abs(center(a)-center(b));
      if(matched>score){score=matched;move=3;}
    }
    scores[i][j]=score;moves[i][j]=move;
  }
  const anchors=[];let i=n,j=m;
  while(i&&j){const move=moves[i][j];if(move===3)anchors.push([--i,--j]);else if(move===2)j--;else i--;}
  anchors.reverse();
  const midpoint=(from+to)/2,words=[...earlier];let conflict=false,li=0,ri=0;
  function gap(lEnd,rEnd){
    const a=left.slice(li,lEnd),b=right.slice(ri,rEnd);
    if(!a.length){words.push(...b);return;}if(!b.length){words.push(...a);return;}
    if(a.at(-1).end<=b[0].start+0.015 || b.at(-1).end<=a[0].start+0.015){
      words.push(...[...a,...b].sort((x,y)=>x.start-y.start));return;
    }
    conflict=true;
    const first=Math.min(a[0].start,b[0].start),last=Math.max(a.at(-1).end,b.at(-1).end);
    const owned=midpoint<first?b:midpoint>last?a:[...a.filter(w=>center(w)<midpoint),...b.filter(w=>center(w)>=midpoint)];
    words.push(...(owned.length?owned:(first+last)/2<=midpoint?a:b));
  }
  for(const [ai,bi] of anchors){gap(ai,bi);const a=left[ai],b=right[bi];words.push(center(a)<midpoint?a:b);li=ai+1;ri=bi+1;}
  gap(left.length,right.length);words.push(...later);
  return {words,conflict};
}
function absoluteWords(result,start,end){
  return (result?.words||[]).filter(w=>typeof w?.text==="string" && w.text.trim() && Number.isFinite(w.start) &&
    Number.isFinite(w.end) && w.end>w.start).map(w=>({text:w.text.trim(),start:clamp(start+w.start,start,end),
      end:clamp(start+w.end,start,end),score:Number.isFinite(w.score)?w.score:null,
      rawText:w.rawText??w.text,selectionReview:!!result.selection?.needsReview})).filter(w=>w.end>w.start);
}

// Frame i owns [i/FPS, (i+1)/FPS). Camera timestamps identify the instants
// sampled, so the last timestamp is not the end of the last CTC interval.
export function timeVisualWindow(result,start,count){
  const gridEnd=start+count/FPS;
  const timed=reading=>reading && {...reading,words:absoluteWords(reading,start,gridEnd)};
  return {...timed(result),gridEnd,hypotheses:(result.hypotheses||[]).map(timed),
    reviewCandidate:timed(result.reviewCandidate),continuousCandidate:timed(result.continuousCandidate)};
}

function movementSignature(frames){
  const sampled=sampledCrops(frames);
  return sampled && signatureFromPixels(sampled.pixels,sampled.count,SIDE);
}

// A personal phrase describes a whole movement. Only a normal pause or an
// explicit Finish certifies its end; an interrupted or overlapping slice cannot.
export function blankReadingEvidence(job,result,quality){
  if(job.kind!=="final" || !job.standalone || job.cap || !quality.ok ||
      (job.reason!=="pause" && job.reason!=="manual"))return null;
  if(result.text?.trim() || result.rawText?.trim() || result.words?.length ||
      result.rawWords?.length || result.reviewCandidate?.text?.trim())return null;
  const frames=job.frames;
  if(frames.length<2 || frames.some(f=>!f.cut || f.detailHold || f.multi || f.multiple))return null;
  const signature=movementSignature(frames);
  if(!validSignature(signature))return null;
  const start=frames[0].t,end=job.lastMotion;
  return {text:"",rawText:"",words:[],signature,start,end,phraseId:job.id,
    segmentId:job.id+"-"+Math.round(start*1000),continues:false,reason:job.reason,
    onsetWall:job.onsetWall,endedAt:job.endpointWall,inferenceMs:Number(result.elapsed)||0,
    coverage:quality.coverage,fps:quality.fps};
}

export function createLiveReader(options){
  return makeReader(options,{
    tracker:prepareTracker,workers:liveWorkers,
    camera:options.openCamera || openWebcam,
    now:()=>performance.now()
  });
}

function makeReader({video,deferCamera=()=>false,rewindReplay,needsAlternatives=()=>false,continuousReading=()=>false,
  phrasePause=()=>DEFAULT_PHRASE_PAUSE,onStatus=()=>{},onFrame=()=>{},onDetailHold=()=>{},
  onDraft=()=>{},onFinal=()=>{},onBlankReading,needsBlankReading=()=>true,onPhraseStart=()=>{},onPhraseEnd=()=>{},onDrop=()=>{}},deps){
  if(!video)throw new TypeError("A video element is required for the live reader.");
  const canvas=document.createElement("canvas"),ctx=canvas.getContext("2d");
  const mouthCanvas=document.createElement("canvas");
  mouthCanvas.width=mouthCanvas.height=SIDE;
  const mouthContext=mouthCanvas.getContext("2d",{willReadFrequently:true});
  let lifecycle="idle",version=0,startPromise=null,worker=null,stream=null,tracker=null,requestId=0,sessionKey="";
  let openingCamera=null;
  let readerReady=false,runtimeInfo=null,warmWorker=false,decodeCount=0,lastRealtimeFactor=0;
  const windowDecoder=createWindowDecoder();
  let clock=0,lastMedia=-1,lastPresented=0,lastTick=0,lastTrackStamp=0,lastUI=0;
  let callback=null,watchdog=null,onTrackEnd=null,frameSource=null,frameReader=null,request=null,processing=false;
  let sourceBase=null,sourceClock=0;
  let pre=[],trace=[],active=null,queue=[],paused=null;
  const mouthSampler=createMouthSampler(mouthContext);
  let invalidStart=null,invalidReported=false,noise=0.25,nextPhrase=0,pendingWindow=null;
  let outstandingDraft=0,visualStatus="",lastCommitted=-1,lastEmitted=[];
  const time=()=>Math.max(0,(deps.now()-clock)/1000);
  const backlog=()=>queue.length+(request?.kind==="final"?1:0);
  const queueLimit=()=>lastRealtimeFactor>1?2:QUEUE_LIMIT;
  const note=(state,message,extra={})=>onStatus({state,message,pending:backlog(),captureSource:frameSource,
    backgroundCapable:frameSource==="track",contextSeconds:CONTEXT,
    overlapSeconds:OVERLAP,draftTargetSeconds:FIRST_DRAFT,ownedStrideSeconds:CONTEXT-OVERLAP,
    readerReady,runtimeInfo,warmWorker,decodeCount,...extra});
  const drop=(reason,start,end,phraseId=null,kind="quality")=>onDrop({reason,start,end,phraseId,kind});
  const statusChanged=(state,message,extra={})=>{if(visualStatus!==state){visualStatus=state;note(state,message,extra);}};
  const resetEvidence=()=>{pre=[];trace=[];mouthSampler.reset();invalidStart=null;invalidReported=false;};
  const visualTime=f=>f?.wall??deps.now();

  function tellWorker(kind,payload,transfers=[]){
    return new Promise((resolve,reject)=>{
      if(!worker){reject(Error("The visual reader is unavailable."));return;}
      const id=++requestId;request={id,kind,resolve,reject};
      try{worker.postMessage({id,...payload},transfers);}catch(e){request=null;reject(e);}
    });
  }
  function stopWorker(){
    if(worker){deps.workers.discard(worker);worker=null;}
    const r=request;request=null;if(r)r.reject(new DOMException("Reader closed.","AbortError"));
  }
  function installWorker(){
    const acquired=deps.workers.acquire(),current=acquired.worker;
    worker=current;warmWorker=acquired.reused;
    current.onmessage=({data})=>{
      if(worker!==current || !request || data.id!==request.id)return;
      if(data.type==="progress"){if(request.kind==="load")note("loading",data.message);return;}
      if(data.type!=="result" && data.type!=="error")return;
      const r=request;request=null;
      if(data.type==="error")r.reject(Error(data.message||"The visual reader failed."));else r.resolve(data.value);
    };
    current.onerror=e=>{
      if(worker!==current)return;
      const err=Error(e.message||"The visual reader worker stopped.");
      if(lifecycle==="running"||lifecycle==="draining")failSession(err);
      else{const r=request;request=null;if(r)r.reject(err);}
    };
  }
  function beginGap(kind,reason,start){
    if(paused?.kind===kind)return;
    if(paused)endGap(start);
    paused={kind,reason,start};statusChanged(kind,reason,{capturing:false});
  }
  function endGap(end){
    if(!paused)return;
    if(end>paused.start+0.02)drop(paused.reason,paused.start,end,null,paused.kind);
    paused=null;resetEvidence();visualStatus="";
  }
  function disposeCamera(){
    openingCamera?.abort();
    openingCamera=null;
    if(callback!==null){
      if(frameSource==="video")video.cancelVideoFrameCallback(callback);else if(frameSource==="animation")cancelAnimationFrame(callback);
      callback=null;
    }
    if(watchdog!==null){clearInterval(watchdog);watchdog=null;}
    document.removeEventListener("visibilitychange",visibility);video.removeEventListener("error",mediaError);
    if(frameReader){const reader=frameReader;frameReader=null;reader.cancel().catch(()=>{});}
    if(stream){
      for(const t of stream.getTracks()){if(onTrackEnd)t.removeEventListener("ended",onTrackEnd);t.stop();}
      if(video.srcObject===stream){video.pause();video.srcObject=null;}stream=null;
    }
    video.classList.remove("mirror");canvas.width=1;canvas.height=1;frameSource=null;sourceBase=null;resetEvidence();
  }
  function failSession(e){
    const err=e instanceof Error?e:Error(String(e));
    const unfinished=new Map();
    for(const turn of [active,pendingWindow,request?.job,...queue]){
      if(turn)unfinished.set(turn.id,turn);
    }
    if(active)drop(err.message,active.frames[0].t,time(),active.id,"error");
    if(pendingWindow)drop(err.message,pendingWindow.start,pendingWindow.end,pendingWindow.id,"error");
    for(const job of queue)drop(err.message,job.frames[0].t,job.frames.at(-1).t,job.id,"error");
    if(request?.job){const j=request.job;drop(err.message,j.frames[0].t,j.frames.at(-1).t,j.id,"error");}
    if(paused)endGap(time());
    for(const [phraseId,turn] of unfinished){
      onPhraseEnd({phraseId,reason:"error",onsetWall:turn.onsetWall,endedAt:turn.endpointWall??turn.lastMotionWall??turn.wall});
    }
    version++;lifecycle="idle";active=null;pendingWindow=null;windowDecoder.clear();queue=[];processing=false;readerReady=false;
    disposeCamera();stopWorker();note("error",err.message,{capturing:false});
  }
  function maybeDone(){
    if(lifecycle!=="draining"||processing||queue.length||request)return;
    pendingWindow=null;windowDecoder.clear();lifecycle="idle";
    if(readerReady&&worker){deps.workers.release(worker);worker=null;}else stopWorker();
    readerReady=false;
    note("idle","Capture stopped. Queued captions have finished.",{capturing:false});
  }
  function queueFinal(job){
    job.queuedAt=deps.now();
    queue.push(job);
    if(backlog()>=queueLimit() && lifecycle==="running" && !paused){
      beginGap("backpressure","The reader is behind. Camera time is paused while queued windows finish.",job.frames.at(-1).t);
    }
    pump();
  }
  function seal(reason){
    if(!active)return;
    const phrase=active;active=null;outstandingDraft++;
    const frames=endpointFrames(phrase.frames.slice(),phrase.lastMotion);
    if(frames.length)queueFinal({kind:"final",id:phrase.id,frames,cap:false,standalone:!phrase.hadCap,reason,
      onsetWall:phrase.onsetWall,lastMotion:Math.max(phrase.lastMotion,frames[0].t),endpointWall:phrase.lastMotionWall});
    pre=[];
  }
  function cap(){
    const phrase=active;if(!phrase)return;
    if(backlog()>=queueLimit()-1){seal("capacity");return;}
    const frames=phrase.frames.slice(),last=frames.at(-1),nextStart=last.t-OVERLAP;
    phrase.hadCap=true;
    const first=Math.max(1,frames.findIndex(f=>f.t>=nextStart)),next=frames[first];
    phrase.frames=frames.slice(first);phrase.nextDraft=last.t+DRAFT_INTERVAL;
    outstandingDraft++;
    queueFinal({kind:"final",id:phrase.id,frames,cap:true,cut:next.t,reason:"continuous",onsetWall:phrase.onsetWall,lastMotion:phrase.lastMotion,endpointWall:visualTime(next)});
  }
  function availableDraft(){
    if(!active||queue.length||processing||request||lifecycle!=="running"||paused)return null;
    const frames=active.frames,last=frames.at(-1);
    if(!last.cut)return null;
    const quiet=last.t-active.lastMotion;
    if(active.restSince!=null && last.t-active.restSince>=END_CONTEXT && last.t-frames[0].t>=MIN_DURATION+1/FPS){
      if(active.endpointFor===active.lastMotion)return null;
      active.endpointFor=active.lastMotion;
      return {kind:"endpoint",id:active.id,frames:endpointFrames(frames.slice(),active.lastMotion),lastMotion:active.lastMotion,token:outstandingDraft};
    }
    // Give a slow device one early read per window; reserve its next slot for
    // the endpoint. Faster readers revisit the latest frames without a draft queue.
    if(quiet>=0.12 || (lastRealtimeFactor>1 && active.nextDraft>0))return null;
    const native=runtimeInfo?.backend==="native";
    if(last.t-frames[0].t+0.0001<(native?FIRST_LOOK:FIRST_DRAFT) ||
      last.t-active.onset<(native?0.16:0.32) || last.t<active.nextDraft)return null;
    active.nextDraft=last.t+DRAFT_INTERVAL;
    return {kind:"draft",id:active.id,frames:frames.slice(),token:outstandingDraft};
  }

  function commit(words,frames,job,start,end,wall,quality,elapsed,boundaryUncertain,review,privateWords){
    if(end<=start)return;
    const clean=words.filter(w=>w.end>start && w.start<end)
      .filter(w=>!lastEmitted.some(old=>sameEvent(old,w) && old.end>w.start))
      .map(w=>({...w,start:Math.max(start,w.start),end:Math.min(end,w.end)}));
    if(!clean.length)return;
    const owned=frames.filter(f=>f.t>=start-1e-5 && f.t<=end+1e-5),good=owned.filter(f=>f.cut);
    const signature=good.length>=2 && owned.at(-1).t>owned[0].t?movementSignature(owned):null;
    const features=good.filter((_,i)=>i%3===0).map(f=>({t:f.t,v:f.v.map(x=>Math.round(x*10000)/10000)}));
    const text=textOf(clean),readyAt=deps.now();
    // Midpoint ownership prevents a private proposal from duplicating a word
    // across a split. The outgoing text retains its own independent CTC path.
    const privateSlice=(privateWords||[]).filter(w=>center(w)>=start && center(w)<end);
    const reviewCandidate=privateSlice.some(w=>w.privateOnly) && textOf(privateSlice)!==text
      ? {text:textOf(privateSlice),words:privateSlice} : null;
    const moving=owned.filter(f=>f.moving);
    const sourceWidths=good.map(f=>f.sourceCropWidthPx).filter(Number.isFinite);
    const activeMotionSeconds=moving.length?Math.min(end-start,moving.at(-1).t-moving[0].t+1/FPS):0;
    const resultAgeMs=Math.max(0,readyAt-wall);
    const timing={...job.timing,resultAgeMs,
      captureToSealMs:Number.isFinite(job.queuedAt)?Math.max(0,job.queuedAt-wall):null};
    lastEmitted=[...lastEmitted,...clean].filter(w=>w.end>=end-2.0);lastCommitted=Math.max(lastCommitted,end);
    onFinal({text,rawText:clean.map(w=>w.rawText??w.text).join(" "),reviewCandidate,selectionReview:!!reviewCandidate||clean.some(w=>w.selectionReview),
      words:clean,start,end,endedAt:wall,readyAt,latencyMs:Math.max(0,readyAt-wall),
      inferenceMs:elapsed,signature,features,featureNames:FEATURES,phraseId:job.id,
      timing,decodeCount,runtimeInfo,onsetWall:job.onsetWall,activeMotionSeconds,staleFinal:resultAgeMs>STALE_MS,
      minSourceCropWidthPx:sourceWidths.length?Math.min(...sourceWidths):null,detailHold:good.some(f=>f.detailHold),
      alternateTexts:job.rawClipText===text?job.alternateTexts||[]:[],
      segmentId:job.id+"-"+Math.round(start*1000),continues:job.cap,reason:job.reason,
      coverage:owned.length?good.length/owned.length:quality.coverage,
      fps:owned.length>1?(owned.length-1)/Math.max(0.001,owned.at(-1).t-owned[0].t):quality.fps,boundaryUncertain,
      finalReview:ownedReview(review,start,end)});
  }
  function rescuePending(reason){
    if(!pendingWindow)return;
    const p=pendingWindow;pendingWindow=null;
    if(p.words.length)commit(p.words,p.frames,{id:p.id,cap:true,reason:"last available window",onsetWall:p.onsetWall,queuedAt:p.queuedAt,timing:p.timing},
      p.start,p.end,p.wall,p.quality,p.elapsed,true,p.review,p.privateWords);
    note("warning",reason,{capturing:lifecycle==="running"&&!paused});
  }
  function readFinal(job,result,quality){
    const first=job.frames[0],last=job.frames.at(-1);
    const {gridEnd}=result;
    let words=result.words,frames=job.frames,start=first.t,conflict=false;
    const preferred=(continuousReading() && result.continuousCandidate)||result.reviewCandidate;
    let privateWords=preferred
      ? preferred.words.map(w=>({...w,privateOnly:true})) : words;
    if(job.standalone&&!pendingWindow){job.rawClipText=result.text;job.alternateTexts=wholeClipChoices(result);}
    let review=reviewFinalAlternatives(privateWords,result.hypotheses,first.t,gridEnd);
    if(pendingWindow && pendingWindow.id!==job.id)rescuePending("A capture boundary needs review.");
    if(pendingWindow){
      const p=pendingWindow;pendingWindow=null;
      const overlapEnd=Math.min(p.end,gridEnd);
      const merged=joinWindows(p.words,words,first.t,overlapEnd);
      privateWords=joinWindows(p.privateWords||p.words,privateWords,first.t,overlapEnd).words;
      words=merged.words;conflict=merged.conflict||p.conflict;frames=unionFrames(p.frames,frames);start=p.start;
      // The newer window re-evaluates its overlap. Earlier owned evidence remains
      // relevant only before the newer window's actual capture interval.
      if(p.start<first.t)review={checked:p.review.checked&&review.checked,
        conflicts:[...ownedReview(p.review,p.start,first.t).conflicts,...review.conflicts]};
    }
    if(conflict)note("warning","Overlapping reads disagree near a word boundary. Check this caption.",{capturing:lifecycle==="running"&&!paused,phraseId:job.id});
    const elapsed=Number(result?.elapsed)||0;
    if(job.cap){
      const crossing=words.find(w=>w.start<job.cut && w.end>job.cut);
      const split=Math.max(start,crossing?crossing.start:job.cut);
      const stable=words.filter(w=>w.end<=split+0.001),tail=words.filter(w=>w.end>split+0.001);
      const endFrame=frames.filter(f=>f.t<=split).at(-1);
      commit(stable,frames,job,start,split,visualTime(endFrame),quality,elapsed,conflict,review,privateWords);
      if(!stable.length && !crossing && split-start>MIN_DURATION){
        drop("The reader returned no words in the committed part of this window.",start,split,job.id,"empty");
      }
      pendingWindow={id:job.id,onsetWall:job.onsetWall,start:split,end:gridEnd,words:tail,frames:frames.filter(f=>f.t>=split-0.0001),
        privateWords:privateWords.filter(w=>center(w)>=split),quality,elapsed,wall:visualTime(last),conflict,review:ownedReview(review,split,gridEnd),timing:job.timing,queuedAt:job.queuedAt};
      return;
    }
    // Quiet tail supplies model context. Attach an adaptation signature only to frames owned by this entry.
    const end=clamp(Math.max(job.lastMotion,...words.map(w=>w.end),...privateWords.map(w=>w.end),...review.conflicts.map(r=>r.at+0.001)),start,gridEnd);
    if(words.length)commit(words,frames,job,start,end,job.endpointWall,quality,elapsed,conflict,review,privateWords);
    else if(end>start+0.15){
      const blank=onBlankReading && needsBlankReading() && blankReadingEvidence(job,result,quality);
      if(blank){
        const readyAt=deps.now(),latencyMs=Math.max(0,readyAt-job.endpointWall);
        const accepted=onBlankReading({...blank,readyAt,latencyMs,decodeCount,runtimeInfo,
          timing:{...job.timing,resultAgeMs:latencyMs,captureToSealMs:Math.max(0,job.queuedAt-job.endpointWall)}});
        if(accepted===true)return;
      }
      drop("The visual sentence reader returned no words.",start,end,job.id,"empty");
    }
  }
  async function execute(job,token){
    // Retain the only outstanding turn even if the device is slow. Skip an
    // obsolete, isolated queued turn when another distinct turn is waiting.
    // Never skip the owning window of a continuous, overlapping decode.
    if(job.kind==="final"&&!job.cap&&!pendingWindow&&deps.now()-job.queuedAt>STALE_MS&&queue.some(j=>j.id!==job.id)){
      drop("A newer turn is waiting. This queued turn expired before inference.",job.frames[0].t,job.frames.at(-1).t,job.id,"stale");
      return;
    }
    const requested=needsRivals(job,needsAlternatives());
    const q=windowQuality(job.frames,job.kind==="draft"?(runtimeInfo?.backend==="native"?FIRST_LOOK:FIRST_DRAFT):MIN_DURATION);
    if(!q.ok){
      if(job.kind==="final"){
        const saved=pendingWindow?.id===job.id?pendingWindow.end:job.frames[0].t;
        rescuePending("The last usable overlap was kept.");
        drop(q.reason,Math.min(saved,job.frames.at(-1).t),job.frames.at(-1).t,job.id,"quality");
      }
      return;
    }
    job.attention=runtimeInfo?.attention===true && continuousReading() && job.kind!=="draft";
    const decoded=await windowDecoder.run(job,requested,async()=>{
      const began=deps.now(),sample=sampledCrops(job.frames),sentAt=deps.now();
      const waiting=tellWorker(job.kind,{type:"decode",count:sample.count,pixels:sample.pixels.buffer,
        sequence:sessionKey+"-"+job.id,alternatives:true,rerank:requested,attention:job.attention},[sample.pixels.buffer]);
      decodeCount++;
      if(request)request.job=job;
      const slow=setTimeout(()=>{
        if(token!==version||request?.job!==job)return;
        const state=lifecycle==="draining"?"draining":paused?.kind||"running";
        note(state,"The model is still reading the captured mouth movement on this device.",{processing:true,decodeKind:job.kind});
      },2400);
      let result;
      try{result=await waiting;}finally{clearTimeout(slow);}
      if(token!==version)return null;
      if(result.runtimeInfo)runtimeInfo=result.runtimeInfo;
      lastRealtimeFactor=(deps.now()-sentAt)/Math.max(1,(job.frames.at(-1).t-job.frames[0].t)*1000);
      return {result:timeVisualWindow(result,job.frames[0].t,sample.count),timing:{prepareMs:Math.max(0,sentAt-began)+(result.normalizeMs||0),
        queueMs:Number.isFinite(job.queuedAt)?Math.max(0,began-job.queuedAt):0,
        reusedFrames:result.reusedFrames,frontMs:result.frontMs,encoderMs:result.encoderMs,nativeRoundTripMs:result.nativeRoundTripMs,
        modelMs:result.modelMs??null,decodeMs:result.decodeMs??null,reusedDecode:false}};
    });
    if(!decoded||token!==version)return;
    const {result,timing}=decoded;
    job.timing=timing;
    if(job.kind==="final"){readFinal(job,result,q);return;}
    if(job.token!==outstandingDraft || !active || job.id!==active.id || lifecycle!=="running")return;
    if(job.kind==="endpoint" && (job.lastMotion!==active.lastMotion || active.restSince==null))return;
    const start=job.frames[0].t,end=job.frames.at(-1).t;
    const unheard=w=>w.end>lastCommitted+0.001 && !lastEmitted.some(old=>sameEvent(old,w));
    const words=result.words.filter(unheard);
    const hypotheses=result.hypotheses.map(h=>({
      words:h.words.filter(unheard),
      visualLogScore:h.visualLogScore
    }));
    const newWall=deps.now(),captureWall=visualTime(job.frames.at(-1));
    if(newWall-captureWall>STALE_MS)return;
    onDraft({text:textOf(words),words,hypotheses,start:Math.max(start,lastCommitted),windowStart:start,end,
      onsetWall:active.onsetWall,detailHold:!!active.detailHold,evidenceOnly:end-active.onset<0.32,captureWall,ageMs:Math.max(0,newWall-captureWall),coverage:q.coverage,fps:q.fps,
      timing:job.timing,decodeCount,runtimeInfo,
      endpoint:job.kind==="endpoint",moving:job.kind==="draft" && active.lastMotion>=end-0.3, motionFresh:job.kind==="draft" && newWall-active.lastMotionWall<300,
      phraseId:job.id,inferenceMs:Number(result.elapsed)||0,provisional:true});
  }
  async function pump(){
    if(processing||request||!worker||(lifecycle!=="running"&&lifecycle!=="draining"))return;
    const job=queue.shift()||availableDraft();if(!job){maybeDone();return;}
    const token=version;processing=true;
    try{await execute(job,token);}
    catch(e){
      if(token===version && e?.name!=="AbortError"){
        const message=e?.message||"The visual model could not read this interval.";
        if(job.kind==="final"){
          rescuePending("The last usable overlap was kept.");
          drop(message,job.frames[0].t,job.frames.at(-1).t,job.id,"inference");
        }
        note("warning",message,{capturing:lifecycle==="running"&&!paused});
      }
    }finally{
      if(token===version){
        if(job.kind==="final" && !job.cap){
          onPhraseEnd({phraseId:job.id,reason:job.reason,onsetWall:job.onsetWall,endedAt:job.endpointWall});
        }
        processing=false;
        if(paused?.kind==="backpressure" && backlog()<=1 && lifecycle==="running"){
          endGap(time());
          if(document.hidden && frameSource!=="track")beginGap("hidden","Camera capture is paused while this tab is hidden.",time());
          else note("running","Camera capture resumed.",{capturing:true});
        }
        if(queue.length)pump();else maybeDone();
      }
    }
  }

  function processFrame(f){
    const t=f.t,motion=f.endpointMotion;
    const gate=Math.max(1,Math.min(3,noise*2.45+0.12));
    const aboveGate=Boolean(f.cut && motion>=gate);
    trace.push({t,good:!!f.cut,aboveGate});trace=trace.filter(s=>s.t>=t-1);
    const recent=trace.slice(-4).filter(s=>s.t>=t-0.21);
    // A one-frame image disturbance changes the image both going in and coming
    // out. Look for movement in three nearby frames before restarting the clock.
    const signals=recent.filter(s=>s.aboveGate);
    const moving=aboveGate && signals.length>=3 && recent.every(s=>s.good);
    f.moving=moving;
    if(!active&&!aboveGate&&f.cut)noise=0.98*noise+0.02*Math.min(motion,4);
    if(!f.cut){
      if(active)active.restSince=null;
      if(invalidStart===null)invalidStart=t;
      if(t-invalidStart>LONG_GAP && !invalidReported){
        invalidReported=true;
        if(active){
          active.frames=active.frames.filter(x=>x.t<invalidStart);
          seal("tracking loss");
        }
        statusChanged("tracking","Mouth tracking is interrupted. Face the camera alone in steady light.",{capturing:false});
      }
    }else if(invalidStart!==null){
      if(invalidReported)drop("Mouth tracking was unavailable.",invalidStart,t,null,"tracking");
      invalidStart=null;invalidReported=false;visualStatus="";
    }
    if(!invalidReported){
      if(active){
        if(f.cut&&f.detailHold&&!active.detailHold){
          active.detailHold=true;
          onDetailHold(active.id);
        }
        active.frames.push(f);
        if(moving){
          active.lastMotion=t;active.lastMotionWall=f.wall;active.restSince=null;
        }else if(f.cut && active.restSince==null){
          active.restSince=t;
        }
        const rest=active.restSince==null?0:t-active.restSince;
        // If a gesture starts just on the boundary, allow a few frames to
        // confirm it. An isolated spike can only delay closing by 120 ms.
        const possibleRestart=rest<active.pauseSeconds+0.12 && signals.some(s=>t-s.t<=0.09);
        if(rest>=active.pauseSeconds && !possibleRestart)seal("pause");
        else if(moving && t-active.frames[0].t>=CONTEXT)cap();
      }else{
        pre.push(f);pre=pre.filter(s=>s.t>=t-PREROLL);
        if(moving){
          const onset=pre.find(frame=>frame.t>=signals[0].t)||f;
          const setting=phrasePause();
          const pauseSeconds=[0.75,1.2,1.5,3].includes(setting)?setting:DEFAULT_PHRASE_PAUSE;
          active={id:"p"+(++nextPhrase),frames:pre.slice(),nextDraft:0,onset:onset.t,onsetWall:onset.wall,lastMotion:t,lastMotionWall:f.wall,restSince:null,pauseSeconds,
            detailHold:pre.some(p=>p.cut&&p.detailHold)};
          onPhraseStart({phraseId:active.id,onsetWall:onset.wall});
          if(active.detailHold)onDetailHold(active.id);
          pre=[];outstandingDraft++;
          statusChanged("running","Reading silent movement.",{capturing:true});
        }else if(f.cut)statusChanged("ready","Watching for mouth movement.",{capturing:true});
      }
    }
    if(f.wall-lastUI>=110){
      lastUI=f.wall;
      const elapsed=trace.length>1?trace.at(-1).t-trace[0].t:0;
      onFrame({time:t,duration:t,activeDuration:active?t-active.frames[0].t:0,
        fps:elapsed>0?(trace.length-1)/elapsed:0,tracked:!!f.cut,coverage:trace.filter(x=>x.good).length/trace.length,
        motion:f.cut?motion:null,contrast:f.cut?f.contrast:null,threshold:gate,active:!!active,
        resting:active?.restSince!=null && t-active.restSince>=0.35,
        motionRecent:!!active && t-active.lastMotion<0.30,pts:f.pts,w:f.w,h:f.h});
    }
    if(active)pump();
  }
  function schedule(){
    if(lifecycle!=="running"||frameSource==="track"||callback!==null||document.hidden)return;
    if(typeof video.requestVideoFrameCallback==="function"){
      frameSource="video";callback=video.requestVideoFrameCallback(tick);
    }else{
      frameSource="animation";callback=requestAnimationFrame(now=>tick(now,{mediaTime:video.currentTime}));
    }
  }
  function ingest(source,width,height,media){
      if(!width || !height || !Number.isFinite(media) || media===lastMedia)return;
      const arrival=deps.now(),priorMedia=lastMedia;lastMedia=media;
      const interrupted=paused?.kind==="stalled" || (priorMedia>=0 && media<priorMedia);
      if(sourceBase===null||interrupted){sourceBase=media;sourceClock=arrival;}
      const wall=Math.min(arrival,sourceClock+(media-sourceBase)*1000),t=Math.max(0,(wall-clock)/1000);
      const wallGap=(arrival-lastPresented)/1000,sourceGap=priorMedia>=0?media-priorMedia:0;lastPresented=arrival;
      if(paused?.kind==="stalled"){endGap(t);lastTick=0;note("running","Camera frames resumed.",{capturing:true});}
      if(paused)return;
      if(lastTick && (sourceGap>LONG_GAP || wallGap>LONG_GAP || interrupted)){
        const start=Math.max(0,(lastTick-clock)/1000);
        seal("camera gap");resetEvidence();drop("No usable camera frames arrived for this interval.",start,t,null,"stalled");
      }
      if(lastTick && wall-lastTick<1000/36)return;
      lastTick=wall;
      const scale=Math.min(1,384/Math.max(width,height)),w=Math.round(width*scale),h=Math.round(height*scale);
      if(canvas.width!==w||canvas.height!==h){canvas.width=w;canvas.height=h;mouthSampler.reset();}
      ctx.drawImage(source,0,0,w,h);
      lastTrackStamp=Math.max(performance.now(),lastTrackStamp+0.1);
      const faces=tracker.detector.detectForVideo(canvas,lastTrackStamp).detections||[];
      const pts=faces.length===1?getPoints(faces[0],w,h,width,height):null;
      const f={t,wall,w,h,pts,multiple:faces.length>1,...mouthSampler.read(source,w,h,pts,tracker.landmarks)};
      processFrame(f);
  }
  function tick(now,meta){
    callback=null;if(lifecycle!=="running"||frameSource==="track")return;
    try{ingest(video,video.videoWidth,video.videoHeight,meta.mediaTime);schedule();}
    catch(e){failSession(e);}
  }
  function fallbackCapture(){
    frameSource=typeof video.requestVideoFrameCallback==="function"?"video":"animation";
    lastMedia=-1;lastTick=0;sourceBase=null;lastPresented=deps.now();
    if(document.hidden)visibility();else schedule();
  }
  function beginCapture(){
    const track=stream?.getVideoTracks()[0],Processor=globalThis.MediaStreamTrackProcessor;
    if(!track||typeof Processor!=="function"){fallbackCapture();return;}
    let reader;
    try{reader=new Processor({track,maxBufferSize:2}).readable.getReader();}
    catch{fallbackCapture();return;}
    frameSource="track";frameReader=reader;
    const generation=version;
    (async()=>{
      try{
        for(;;){
          const item=await reader.read();if(item.done)break;
          const frame=item.value;
          try{
            if(generation!==version||lifecycle!=="running"||frameReader!==reader)break;
            const stamp=Number.isFinite(frame.timestamp)?frame.timestamp/1e6:deps.now()/1000;
            ingest(frame,frame.displayWidth||frame.codedWidth,frame.displayHeight||frame.codedHeight,stamp);
          }finally{frame.close();}
        }
        if(generation===version&&lifecycle==="running"&&frameReader===reader){
          seal("frame source ended");resetEvidence();note("warning","The camera frame stream ended. Switching to the visible-tab reader.");
        }
      }catch(e){
        if(generation===version && lifecycle==="running" && frameReader===reader){
          seal("frame source interrupted");resetEvidence();
          note("warning","Camera frame streaming was interrupted. Switching to the visible-tab reader.",{detail:e?.message});
        }
      }finally{
        try{await reader.cancel();}catch{}try{reader.releaseLock();}catch{}
        if(generation===version && lifecycle==="running"&&frameReader===reader){
          frameReader=null;fallbackCapture();
        }
      }
    })();
  }
  function visibility(){
    if(lifecycle!=="running")return;
    if(frameSource==="track"){
      if(!paused)note("running",document.hidden?"Reading the camera track while the app is in the background.":"Camera capture is active.",{capturing:true});
      return;
    }
    if(document.hidden){
      if(paused?.kind==="backpressure")return;
      if(callback!==null){
        if(frameSource==="video")video.cancelVideoFrameCallback(callback);else cancelAnimationFrame(callback);callback=null;
      }
      seal("tab hidden");resetEvidence();beginGap("hidden","Camera capture is paused while this tab is hidden. Keep the app visible beside the call.",time());
    }else{
      if(paused?.kind==="hidden"){
        endGap(time());lastPresented=deps.now();lastTick=0;
        if(backlog()>=queueLimit())beginGap("backpressure","Camera time is paused while queued windows finish.",time());
        else note("running","Camera capture resumed.",{capturing:true});
      }
      schedule();
    }
  }
  function mediaError(){if(lifecycle==="running"&&frameSource!=="track"){note("warning","The webcam video stopped.",{capturing:false});stop();}}
  function checkStall(){
    if(lifecycle!=="running" || paused || (document.hidden&&frameSource!=="track"))return;
    if(deps.now()-lastPresented>1500){
      seal("camera stalled");resetEvidence();
      beginGap("stalled","Camera frames stopped. Keep the app visible and check which app is using the camera.",Math.max(0,(lastPresented-clock)/1000));
    }
  }
  async function open(token){
    if(!ctx||!mouthContext)throw Error("This browser could not create an image-processing canvas.");
    if(!navigator.mediaDevices?.getUserMedia)throw Error("Open the app directly over HTTPS or localhost to use a webcam.");
    lifecycle="loading";
    const replay=deferCamera();
    async function openPreview(){
      note("loading",replay?"Opening the selected clip.":"Opening the webcam. Allow camera access if prompted.",{capturing:false});
      openingCamera=new AbortController();
      const signal=openingCamera.signal;
      const incoming=await deps.camera({signal,onStatus:message=>{
        if(token===version)note("loading",message,{capturing:false});
      }});
      if(token!==version){for(const tr of incoming.getTracks())tr.stop();throw new DOMException("Start cancelled.","AbortError");}
      stream=incoming;video.classList.add("mirror");
      await startCameraPreview(video,stream,{signal});
      if(replay && rewindReplay)await rewindReplay(signal);
      if(token!==version)throw new DOMException("Start cancelled.","AbortError");
      openingCamera=null;
      note("loading",replay?"Video frames ready.":"Camera preview ready. Preparing the reader…",{previewReady:true});
    }
    try{
      // Obtain a live picture before downloading the model. Recorded clips start
      // only once inference is ready, to retain their opening frames.
      if(!replay)await openPreview();
      note("loading","Preparing the visual tracker and sentence model.",{capturing:false});
      if(preparingLive){
        await preparingLive;
        if(token!==version)throw new DOMException("Start cancelled.","AbortError");
      }
      installWorker();
      const preparedAt=deps.now();
      const [loaded,model]=await Promise.all([deps.tracker(),tellWorker("load",{type:"load",verifyBackend:false})]);
      if(token!==version)throw new DOMException("Start cancelled.","AbortError");
      tracker=loaded;readerReady=true;runtimeInfo=model?.runtimeInfo||null;
      sessionKey=crypto.randomUUID();
      note("loading","Visual reader ready. Starting capture…",{previewReady:!replay,prepareMs:deps.now()-preparedAt});
      if(replay)await openPreview();
      if(stream.getVideoTracks()[0]?.readyState!=="live")throw Error("The video source disconnected during startup. Select the camera and try again.");
      clock=deps.now();lastPresented=clock;lastTick=0;lastUI=0;lastMedia=-1;sourceBase=null;noise=0.25;
      nextPhrase=0;lastCommitted=-1;lastEmitted=[];pendingWindow=null;windowDecoder.clear();decodeCount=0;lastRealtimeFactor=0;active=null;paused=null;
      resetEvidence();visualStatus="";lifecycle="running";
      document.addEventListener("visibilitychange",visibility);video.addEventListener("error",mediaError);
      onTrackEnd=()=>{
        if(lifecycle==="running"){note("warning","The active camera track ended.",{capturing:false});stop();}
      };
      for(const tr of stream.getVideoTracks())tr.addEventListener("ended",onTrackEnd);
      watchdog=setInterval(checkStall,500);
      beginCapture();
      if(!paused)note("running","Camera ready. Mouth a sentence naturally.",{capturing:true});
    }catch(e){
      if(token===version)failSession(e);
      throw e;
    }
  }
  function start(){
    if(lifecycle==="disposed")return Promise.reject(Error("This live reader has been disposed."));
    if(lifecycle==="running")return Promise.resolve();
    if(lifecycle==="loading"&&startPromise)return startPromise;
    if(lifecycle==="draining")return Promise.reject(Error("The previous camera session is still finishing."));
    const token=++version;
    startPromise=open(token).finally(()=>{if(token===version)startPromise=null;});
    return startPromise;
  }
  function flush(){if(lifecycle==="running"&&active){seal("manual");resetEvidence();}}
  function stop(){
    if(lifecycle==="loading"){
      version++;startPromise=null;stopWorker();disposeCamera();lifecycle="idle";note("idle","Camera start cancelled.",{capturing:false});return;
    }
    if(lifecycle!=="running")return;
    lifecycle="draining";
    seal("session end");if(paused)endGap(time());
    if(invalidReported && invalidStart!==null)drop("Mouth tracking was unavailable.",invalidStart,time(),null,"tracking");
    disposeCamera();note("draining","Camera stopped. Finishing captured speech.",{capturing:false});pump();maybeDone();
  }
  function dispose(){
    version++;lifecycle="disposed";active=null;queue=[];pendingWindow=null;windowDecoder.clear();paused=null;processing=false;readerReady=false;
    startPromise=null;outstandingDraft++;stopWorker();disposeCamera();
  }
  return {start,stop,flush,dispose,hasActivePhrase:()=>Boolean(active)};
}
