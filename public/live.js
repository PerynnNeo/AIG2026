import {createLiveReader} from "./live-vision.js";
import {createPersonalizer} from "./live-learning.js";
import {createLiveOutput} from "./live-output.js";
import {bindVoiceSetup} from "./live-setup.js";
import {bindLiveCamera} from "./live-camera-input.js";
import {bindWordRepair, wordSpans} from "./live-word-repair.js";
import {createRepairCapture} from "./live-repair-capture.js";

import {createPredictivePlayback} from "./live-predictive-playback.js";
import {makePredictor, predictNext, previewWords} from "./live-prediction.js";
import {loadConversationCorpus} from "./conversation-corpus.js";
import {finalNeedsReview,shortReplyReview,finalCaptionDisposition} from "./live-final-review.js";

const el=id=>document.getElementById(id);
const menuToggle=el("nav-toggle");
const navigation=el("site-navigation");
const narrowScreen=window.matchMedia("(max-width: 760px)");
function closeNavigation(returnFocus=false){
  if(menuToggle.getAttribute("aria-expanded")!=="true")return;
  menuToggle.setAttribute("aria-expanded","false");
  if(returnFocus)menuToggle.focus();
}
menuToggle.addEventListener("click",()=>{
  menuToggle.setAttribute("aria-expanded",String(menuToggle.getAttribute("aria-expanded")!=="true"));
});
navigation.addEventListener("click",event=>{if(event.target.closest("a"))closeNavigation();});
document.addEventListener("keydown",event=>{
  if(event.key==="Escape"&&menuToggle.getAttribute("aria-expanded")==="true"){
    event.preventDefault();closeNavigation(true);
  }
});
document.addEventListener("click",event=>{
  if(!event.target.closest(".mast"))closeNavigation();
});
narrowScreen.addEventListener("change",()=>{
  closeNavigation();
  if(narrowScreen.matches&&navigation.contains(document.activeElement))menuToggle.focus();
});
const cameraInput=bindLiveCamera();
const mode=()=>el("speech-mode-predictive").checked ? "predictive" : "continuous";
const traceEvent=(name,detail)=>window.dispatchEvent(new CustomEvent("rentak:"+name,{detail:{...detail,atMs:performance.now()}}));
function showPrediction(preview="",status="") {
  if(el("predictive-preview").textContent!==preview)el("predictive-preview").textContent=preview;
  if(el("predictive-status").textContent!==status)el("predictive-status").textContent=status;
}
let predictive;
let predictWords=predictNext;
let availableCorpus=null, sessionCorpus=null;
const account=globalThis.rentakAccount;
const storageKey=globalThis.rentakStorageKey||((key)=>key);
function warmConversationCorpus() {
  if (availableCorpus) return;
  loadConversationCorpus().then(corpus => {
    availableCorpus = corpus;
    if (sessionCorpus !== corpus && ["idle","error","loading"].includes(phase)) {
      sessionCorpus = corpus;
      refreshPredictor();
    }
  }).catch(() => { /* The small built-in model remains available for this session. */ });
}
function refreshPredictor(){
  predictWords=sessionCorpus ? makePredictor(undefined,[],sessionCorpus) : predictNext;
  if(mode()==="continuous")predictive?.limitMovement(false);
  else predictive?.pause();
  showPrediction();
}
const prefKey=storageKey("silent-speech.live.learn.v1");
const calibrationChangedKey=storageKey("silent-speech.live.calibration-change.v1");
const localExamplesKey=storageKey("silent-speech.live.examples.v1");
const learner=createPersonalizer({key:localExamplesKey});
let calibrationMode=account?.mode;
let calibrationSamples=[], calibrationRequest=0, calibrationError="", removingExamples=false;
const records=new Map(),order=[];
// A model window can finish while its speaker is still in the same turn.
// Keep only its text and review evidence until the phrase closes.
const openTurns=new Map(),incompleteTurns=new Set();
const detailHeldTurns=new Set();
const detailHoldMessage="Small mouth image · move closer or confirm the words";
const readingRevisions=new Map();
function nextRevision(phraseId){
  const revision=(readingRevisions.get(phraseId)||0)+1;
  readingRevisions.set(phraseId,revision);
  if(readingRevisions.size>160)readingRevisions.delete(readingRevisions.keys().next().value);
  return revision;
}
const uid=()=>crypto.randomUUID();
const learnEnabled=()=>el("learn-opt").checked;
const units=ms=>Number.isFinite(ms)?(ms/1000).toFixed(ms>=1000?1:2)+" s":"—";
const span=(t,n=1)=>Number.isFinite(t)?t.toFixed(n):"—";
let reader=null,run=0,phase="idle",closing=false,latest=null,editId=null,voiceSetup,draftId=null;
let mainText="",draftText="",latestPublic="",notes="",lastVoiceMessage="";
let lastTraceTime=0,traceValues=[],errorAt=0,clearing=false,floating=null;
let typedRecord=null;
let wordRepair;
const repairCapture=createRepairCapture();
// Predictive playback can start before a final transcript card exists.
const startedBeforeFinal=new Map();
let warming=null;
const firstCaptionTurns=new Set();
const voiceOnsets=new Map();
function rememberOnset(ev){
  if(!Number.isFinite(ev.onsetWall)||voiceOnsets.has(ev.phraseId))return;
  voiceOnsets.set(ev.phraseId,{at:ev.onsetWall,played:false});
  if(voiceOnsets.size>100)voiceOnsets.delete(voiceOnsets.keys().next().value);
}
function markFirstCaption(ev){
  if(!ev.text || !Number.isFinite(ev.onsetWall) || firstCaptionTurns.has(ev.phraseId))return;
  firstCaptionTurns.add(ev.phraseId);
  if(firstCaptionTurns.size>100)firstCaptionTurns.delete(firstCaptionTurns.values().next().value);
  const firstCaptionMs=Math.max(0,performance.now()-ev.onsetWall);
  el("first-caption").textContent=units(firstCaptionMs);
  traceEvent("timing",{kind:"first-caption",phraseId:ev.phraseId,firstCaptionMs});
}
function showRuntime(info){
  if(!Number.isInteger(info?.threads))return;
  const name=info.backend==="native"?"Native · "+(info.provider||"ONNX Runtime"):"WASM";
  el("reader-runtime").textContent=name+" · "+info.threads+" thread"+(info.threads===1?"":"s")+
    (info.attention?" · Attention decoder available":"")+(info.fallback?" (fallback)":"");
}
el("warm-reader").onclick=async()=>{
  if(warming){warming.abort();return;}
  const controller=new AbortController();
  warming=controller;
  el("warm-reader").textContent="Cancel preparation";
  const report=text=>{el("warm-status").textContent=text;};
  try{
    const {prepareLiveReader}=await import("./live-vision.js");
    const result=await prepareLiveReader({signal:controller.signal,onStatus:report});
    showRuntime(result.runtimeInfo);
    report("Reader prepared in "+units(result.prepareMs)+"."+((phase==="idle"||phase==="error")?" Start the live session to open your camera.":""));
  }catch(error){ report(controller.signal.aborted?"Preparation cancelled.":error.message); }
  finally{warming=null;el("warm-reader").textContent="Prepare reader without camera";}
};
window.addEventListener("pagehide",()=>warming?.abort());

function notice(text,error=false){
  el("session-status").textContent=text;
  el("session-status").classList.toggle("error",error);
}
function showCaption(){
  wordRepair?.refresh();
  document.querySelector(".stage").toggleAttribute("data-idle",phase==="idle" && !mainText && !draftText && !latestPublic);
  el("review-latest").hidden=!latest?.held;
  const prompt=phase==="loading"?"Preparing the reader. Wait before mouthing."
    :phase==="ready"||phase==="running"?"Mouth your reply.":phase==="idle"?"Ready when you are.":"";
  el("caption").textContent=mainText||(draftText?"":prompt);
  el("draft").textContent=draftText;
  const publicCaption=latestPublic||"Waiting for captions.";
  if(el("aud-final").textContent!==publicCaption)el("aud-final").textContent=publicCaption;
  el("aud-draft").textContent="";
  output.setPublicCaption?.(latestPublic);
  if(floating&&!floating.win.closed){
    if(floating.final.textContent!==publicCaption)floating.final.textContent=publicCaption;
    floating.draft.textContent="";
  }
}
el("review-latest").onclick=()=>{ if(latest?.held) openEdit(latest.id); };
function stageControls(){
  wordRepair?.refresh();
  const active=!["idle","error"].includes(phase);
  cameraInput.setActive(active);
  el("warm-reader").disabled=active;
  el("start").hidden=active;
  el("stop").hidden=!active||closing;
  el("stop").textContent=phase==="loading"?"Cancel start":"End session";
  el("flush").hidden=!["running","ready","backpressure","warning"].includes(phase);
  el("flush").disabled=closing;
  const state={idle:"Camera off",loading:"Preparing",ready:"Watching",running:"Reading live",backpressure:"Catching up",hidden:"Capture paused",stalled:"Camera stalled",tracking:"Find your face",warning:"Check caption",draining:"Finishing",error:"Stopped"}[phase]||phase;
  el("capture-state").textContent=state;el("aud-status").textContent=state;
  el("capture-state").classList.toggle("live",phase==="running"||phase==="ready");
  if(!active||(phase==="loading"&&!el("cam").srcObject)){
    el("cam-empty").hidden=false;el("face-label").hidden=true;el("video-state").textContent="Off";
  }
  if(!active)draftText="";
  if(!active||!mainText)showCaption();
}
function trainingPanel(){
  const {samples,phrases,persistent}=learner.stats();
  el("training-count").textContent=samples+" example"+(samples===1?"":"s")+" · "+phrases+" phrase"+(phrases===1?"":"s")+
    (!persistent && !calibrationSamples.length?" · this tab only":"")+(calibrationError?" · "+calibrationError:"");
  el("training-state").textContent=learnEnabled()?"On":"Off";
}
function defaultLearningEnabled(){
  return calibrationMode==="calibrated" || calibrationSamples.filter(s=>s.id.startsWith("personal-")).length>=2;
}
function loadLearningPreference(){
  let enabled=defaultLearningEnabled();
  try{const pref=localStorage.getItem(prefKey);if(pref!==null)enabled=pref==="true";}catch{}
  el("learn-opt").checked=enabled;
}
loadLearningPreference();
function reconcilePersonalReadings(){
  const saved=new Set(learner.examples().map(s=>s.id));
  let changed=false;
  for(const r of [...records.values(),...Array.from(openTurns.values()).flat()]){
    if(r.taught&&!saved.has(r.id)){r.taught=false;updateCard(r);}
    if(r.confirmed||r.autoReleased||(!r.match&&!r.personalized))continue;
    const matching=learnEnabled()&&r.signature&&learner.suggest(r.signature,r.visual??r.raw);
    if(matching&&matching.text===r.match?.text){r.match=matching;continue;}
    if(r.blankReading){
      if(editId===r.id)el("edit").close();
      records.delete(r.id);
      const position=order.indexOf(r.id);
      if(position>=0)order.splice(position,1);
      r.dom?.li.remove();
      if(r===latest){
        latest=records.get(order.at(-1))||null;mainText=latest?.text||"";
        el("caption-kind").textContent=latest?.why||"No words captured";
      }
      showTranscriptCount();
      changed=true;
      continue;
    }
    const previous=r.text;
    r.match=null;r.personalized=false;r.text=r.visual??r.raw;r.held=true;r.why="Review visual reading";updateCard(r);
    if(r.id===editId){
      if(el("revision").value===previous)el("revision").value=r.text;
      el("personal-choice").hidden=true;
    }
    if(r===latest){mainText=r.text;el("caption-kind").textContent=r.why;}
    changed=true;
  }
  if(changed){
    if(openTurns.has(draftId))draftText=openTurns.get(draftId).map(r=>r.text).join(" ");
    showCaption();
  }
}
async function accountExamples(path="",method="GET"){
  const response=await fetch("/api/account/calibration"+path,{method,cache:"no-store",signal:AbortSignal.timeout(8000),
    headers:{"X-Rentak-Account":account.id}});
  if(!response.ok)throw Error("Account examples are unavailable. Refresh and try again.");
  const result=await response.json();
  if(result.account?.id!==account.id)throw Error("The signed-in account changed. Refresh to continue.");
  return result;
}
async function refreshCalibration(){
  if(!account)return;
  const request=++calibrationRequest;
  try{
    const {samples,account:owner}=await accountExamples();
    if(request!==calibrationRequest)return;
    const previousDefault=defaultLearningEnabled();
    learner.setCalibration(samples);calibrationSamples=samples;calibrationError="";
    calibrationMode=owner.mode;
    if(previousDefault!==defaultLearningEnabled())loadLearningPreference();
  }catch{
    if(request!==calibrationRequest)return;
    learner.setCalibration([]);calibrationSamples=[];calibrationError="Couldn’t load account examples";
  }
  reconcilePersonalReadings();trainingPanel();
  if(el("examples").open)renderExamples();
}
window.addEventListener("storage",event=>{
  if(event.key===prefKey||event.key===localExamplesKey||event.key===null){
    if(event.key!==prefKey)learner.reload();
    if(event.key!==localExamplesKey)loadLearningPreference();
    reconcilePersonalReadings();trainingPanel();
    if(el("examples").open)renderExamples();
  }
  if(account && [calibrationChangedKey,"rentak.account.changed.v1",null].includes(event.key))void refreshCalibration();
});
document.addEventListener("visibilitychange",()=>{if(account&&!document.hidden)void refreshCalibration();});
void refreshCalibration();
el("learn-opt").onchange=()=>{
  try{localStorage.setItem(prefKey,String(learnEnabled()));}catch{}
  reconcilePersonalReadings();trainingPanel();
};
function setAudioStatus(text){
  lastVoiceMessage=text||"";
  el("output-progress").textContent=lastVoiceMessage;el("output-progress").hidden=!lastVoiceMessage;
  if(voiceSetup&&text)voiceSetup.note(text);
}
const output=createLiveOutput({
  onStatus:setAudioStatus,
  onState:s=>{
    predictive?.syncOutput(s);
    voiceSetup?.render(s);
    wordRepair?.refresh();
    for(const r of records.values()){
      if(["Queued","Playing"].includes(r.audio)&&!s.pendingIds.includes(r.id)&&s.playingId!==r.id&&s.generatingId!==r.id){
        r.audio="Playback ended";updateCard(r);
      }
    }
    if(!s.enabled&&!s.generatingId&&!s.playingId&&!s.queued){
      el("output-progress").hidden=true;
    }else if(s.enabled&&s.queued>0){
      el("output-progress").hidden=false;
      el("output-progress").textContent=(lastVoiceMessage?lastVoiceMessage+" · ":"")+s.queued+" in voice queue";
    }
  },
  onLatency:e=>{
    const onset=voiceOnsets.get(e.meta?.phraseId);
    const firstVoiceMs=onset && !onset.played && !e.meta?.replay ? Math.max(0,performance.now()-onset.at) : null;
    if(Number.isFinite(firstVoiceMs)){
      onset.played=true;el("first-voice").textContent=units(firstVoiceMs);
    }
    if(onset && !e.meta?.replay)el("voice-delay").textContent=units(e.endToAudioMs);
    traceEvent("playback",{kind:"start",phraseId:e.meta?.phraseId||"",jobId:e.id,revision:e.meta?.revision,
      firstVoiceMs,releaseKind:e.meta?.releaseKind||"final",wordCount:e.text?.trim().split(/\s+/).length||0});
    if(predictive?.start(e.id))return;
    const r=records.get(e.id);if(!r)return;
    r.startedText=e.meta?.coveredText??e.text;
    if(r.source==="typed"||r.confirmed){latestPublic=r.text;showCaption();}
    r.audio="Playing";r.delay=e.endToAudioMs;if(!e.meta?.replay&&r.source!=="typed")el("voice-delay").textContent=units(e.endToAudioMs);updateCard(r);
  },
  onSpoken:e=>{
    const r=records.get(e.id);if(r){r.audio="Spoken";updateCard(r);}
    setAudioStatus("Voice playback finished.");
  },
  onError:e=>{
    predictive?.failed(e.id);
    traceEvent("playback",{kind:"failed",phraseId:e.meta?.phraseId||"",releaseKind:e.meta?.releaseKind||"final"});
    const r=records.get(e.id);if(r){r.audio="Playback failed";updateCard(r);}
    setAudioStatus(e.message||"Audio could not play.");
  }
});
predictive=createPredictivePlayback({output,predict:words=>predictWords(words),
  onStart:event=>{
    const record=Array.from(records.values()).find(r=>r.phraseId===event.phraseId);
    if(record)record.startedText=event.text;
    else startedBeforeFinal.set(event.phraseId,event.text);
    if(!record?.autoReleased)latestPublic=event.text;
    showCaption();
    traceEvent("decision",{kind:"started",phraseId:event.phraseId,jobId:event.jobId,revision:event.revision,releaseKind:event.kind,wordCount:event.wordCount});
  },
  onDecision:event=>{
    traceEvent("decision",event);
    if(event.kind==="audio-skipped")setAudioStatus("Voice fell behind. The phrase is in your transcript.");
  }
});
document.querySelector(".speech-modes").addEventListener("change",()=>{
  predictive.pause();
  if(draftId!==null){
    draftText=(openTurns.get(draftId)||[]).map(part=>part.text).join(" ");
    showCaption();
  }
  showPrediction();
});
voiceSetup=bindVoiceSetup(output,{onMute:()=>predictive.pause()});
function canMouthWord(){
  return !!reader && !closing && ["ready","running","warning"].includes(phase)
    && reader.hasActivePhrase?.()===false && !window.rentakReplay?.hasClip();
}
function pauseForEdit(record){
  output.cancel(record.id);
  predictive.pause(record.phraseId);
}
wordRepair=bindWordRepair({
  getLatest:()=>latest,getRecord:id=>records.get(id),canCapture:canMouthWord,
  canSpeak:()=>output.getState().enabled,onOpen:pauseForEdit,
  captureWord:({signal})=>repairCapture.request(signal),
  onCommit:({id,revision,original,text,index,speak})=>{
    const record=records.get(id);
    if(!record || record.revision!==revision || record.text!==original)return false;
    confirmReading(record,text,{speak,index});
    return true;
  }
});
function weakWords(words){
  const scores=(words||[]).map(w=>w.score).filter(Number.isFinite);
  return !scores.length||Math.min(...scores)<0.18||scores.reduce((a,b)=>a+b,0)/scores.length<0.45;
}
function playRecord(r,replay=false,spokenText=r.text){
  if(r.held||!output.getState().enabled)return false;
  const releaseKind = replay?"replay":r.source==="typed"?"typed":r.confirmed?"confirmed":"final";
  const revision=r.revision;
  if(output.enqueue(r.id,spokenText,{endedAt:r.endedAt,replay,phraseId:r.phraseId,jobId:r.id,revision:r.revision,releaseKind,coveredText:r.text,
    valid:()=>!r.held&&r.revision===revision})){r.audio="Queued";return true;}
  r.audio="Waiting for manual playback";return false;
}
function createCard(r){
  const li=document.createElement("li");li.className="record";
  const line=document.createElement("p"),info=document.createElement("p"),actions=document.createElement("div"),details=document.createElement("details");
  line.className="line";info.className="rowinfo";actions.className="rowactions";details.className="small";
  const typed=r.source==="typed";
  const correction=document.createElement("button");correction.className="text";
  correction.textContent=typed?"Edit typed reply":"Correct or teach";
  correction.onclick=()=>typed?editTyped(r):openEdit(r.id);
  const read=document.createElement("button");read.className="text";read.textContent="Speak";read.onclick=()=>{
    if(r.held){openEdit(r.id);return;}
    if(!output.getState().enabled){voiceSetup.open();return;}
    if(!playRecord(r,r.audio==="Spoken"))setAudioStatus("The voice queue is full or already contains this phrase.");updateCard(r);
  };
  actions.append(correction,read);
  if(!typed){
    const repair=document.createElement("button");
    repair.type="button";repair.className="text";repair.textContent="Fix one word";
    repair.setAttribute("aria-controls","word-repair");
    repair.onclick=()=>wordRepair.open(r,repair);
    actions.append(repair);
  }
  li.append(line,info,actions);
  if(!typed){
  const summary=document.createElement("summary");summary.textContent="Recognition evidence";
  const raw=document.createElement("p"),wordScores=document.createElement("p"),measure=document.createElement("p");
  raw.textContent=r.blankReading?"The sentence reader returned no words.":"Original reader output · "+r.raw;
  wordScores.textContent=(r.words||[]).map(w=>w.text+" "+span(w.start)+"–"+span(w.end)+" s ("+(Number.isFinite(w.score)?Math.round(w.score*100)+"%":"—")+")").join(" · ");
  const detail=Number.isFinite(r.cropWidth)?" · narrowest mouth crop "+Math.round(r.cropWidth)+" source pixels":"";
  measure.textContent="Frame coverage "+(Number.isFinite(r.coverage)?Math.round(r.coverage*100)+"%":"unavailable")+detail+" · inference "+units(r.inferenceMs)+". Percentages beside words are subword emission scores.";
  details.append(summary,raw,measure,wordScores);
  if(r.alternatives?.length){
    const rivals=document.createElement("p");rivals.textContent="Other plausible words · "+r.alternatives.join(" · ");details.append(rivals);
  }
  li.append(details);
  }
  r.dom={li,line,info,read,correction};
  el("history").prepend(li);updateCard(r);
}
function updateCard(r){
  if(!r?.dom)return;
  r.dom.line.textContent=r.text;
  const status=r.confirmed?"Confirmed":(r.why||"Committed");
  const origin=r.source==="typed"?["Typed reply"]:[span(r.start)+"–"+span(r.end)+" s",status];
  r.dom.info.textContent=[...origin,r.taught?"Example saved":"",r.audio||""].filter(Boolean).join(" · ");
  r.dom.read.disabled=r.audio==="Queued"||r.audio==="Playing";
  r.dom.read.textContent=r.audio==="Spoken"?"Speak again":"Speak";
  if(r.source!=="typed")r.dom.correction.textContent=r.held?"Review & confirm":"Correct or teach";
  if(r===typedRecord)typedControls();
}
function wholePhrase(parts){
  if(parts.length===1)return parts[0];
  const first=parts[0],last=parts.at(-1),held=parts.find(part=>part.held);
  const join=field=>parts.map(part=>part[field]).filter(Boolean).join(" ");
  const finite=field=>parts.map(part=>part[field]).filter(Number.isFinite);
  const cropWidths=finite("cropWidth"),text=join("text"),raw=join("raw");
  const measured=parts.filter(p=>Number.isFinite(p.coverage)&&p.end>p.start);
  const duration=measured.reduce((sum,p)=>sum+p.end-p.start,0);
  return {...last,start:first.start,text,raw,visual:join("visual"),words:parts.flatMap(p=>p.words),
    held:!!held,why:held?.why||last.why,wordChanges:parts.flatMap(p=>p.wordChanges),
    alternatives:[...new Set(parts.flatMap(p=>p.alternatives))],alternateTexts:raw!==text?[raw]:[],
    cropWidth:cropWidths.length?Math.min(...cropWidths):null,
    coverage:duration?measured.reduce((sum,p)=>sum+(p.end-p.start)*p.coverage,0)/duration:null,
    // A segment's movement signature only describes that segment's wording.
    signature:null,multiWindow:true,match:null,personalized:parts.some(p=>p.match),
    inferenceMs:finite("inferenceMs").reduce((sum,ms)=>sum+ms,0)};
}
function finishPhrase(ev,blankMatch=null){
  const disposition=finalCaptionDisposition(ev);
  const visual=disposition.text,raw=disposition.raw;if(!visual&&!blankMatch)return;
  const match=blankMatch||(learnEnabled()&&ev.signature?learner.suggest(ev.signature,visual):null);
  const conflict=Boolean(match&&!match.agreesWithModel);
  const policy=mode();
  const continuous=policy==="continuous";
  const uncertain=disposition.requiresConfirmation||finalNeedsReview(policy,ev.finalReview);
  const detailHold=ev.detailHold||detailHeldTurns.has(ev.phraseId);
  const parts=openTurns.get(ev.phraseId)||[];
  const wordCount=(ev.words?.length||0)+parts.reduce((sum,part)=>sum+part.words.length,0);
  const shortReason=detailHold?detailHoldMessage:wordCount>2?"":shortReplyReview(ev,match?.agreesWithModel);
  const stale=ev.staleFinal??(ev.latencyMs>6000);
  const alternatives=[...new Set((ev.finalReview?.conflicts||[]).map(v=>(v.raw||"(no word)")+" / "+(v.alternative||"(no word)")))].slice(0,8);
  const weak=weakWords(ev.words)||Boolean(ev.boundaryUncertain)||uncertain||Boolean(shortReason)||stale;
  const segment={id:uid(),phraseId:ev.phraseId,revision:ev.revision,raw,visual,text:conflict?match.text:visual,
    alternatives,alternateTexts:disposition.alternatives,wordChanges:ev.finalReview?.conflicts||[],match,signature:ev.signature,words:disposition.words||[],start:ev.start,end:ev.end,
    coverage:ev.coverage,cropWidth:ev.minSourceCropWidthPx,inferenceMs:ev.inferenceMs,endedAt:ev.endedAt,held:closing||conflict||weak,confirmed:false,taught:false,
    blankReading:!!blankMatch,why:blankMatch?"Personal suggestion · no visual words · confirm":stale?"Delayed reading · confirm before sharing":conflict?"Personal suggestion · confirm":ev.reviewCandidate?"Private visual suggestion · confirm":shortReason||(
      uncertain?(alternatives.length?"Competing words · confirm":"Alternatives unavailable · confirm"):closing?"Awaiting your confirmation":ev.boundaryUncertain?"Window boundary · review":weak?"Weak visual evidence · review":match?"Personal examples agree":"Committed"),audio:""};
  if(continuous){
    segment.held=closing;
    segment.autoReleased=!closing;
    segment.why=closing?"Session ended":match?"Personal reading":"Live reading";
  }else if(incompleteTurns.has(ev.phraseId)||(ev.reason&&!["pause","manual","continuous","session end"].includes(ev.reason))){
    segment.held=true;segment.why="Incomplete reading · confirm";
  }
  parts.push(segment);
  const decision=predictive.final(continuous?{...ev,releaseText:segment.text,awaitingVoice:voiceSetup.awaitingVoice()}:ev,
    continuous?closing:parts.some(p=>p.held),policy);
  if(!continuous&&decision.repair&&(!detailHold||decision.sounded)){
    segment.held=true;segment.why="Earlier audio may differ · correct or confirm";
    if(decision.sounded)segment.audio="Earlier words played";
  }
  if(ev.continues){
    openTurns.set(ev.phraseId,parts);
    draftId=ev.phraseId;draftText=parts.map(p=>p.text).join(" ");
    if(!output.getState().enabled&&!parts.some(p=>p.held))latestPublic=draftText;
    el("caption-kind").textContent="Reading the rest of the phrase";showCaption();
    traceEvent("reading",{kind:"continuation",phraseId:ev.phraseId,revision:ev.revision,wordCount:ev.words.length,policy});
    return;
  }
  openTurns.delete(ev.phraseId);
  const r=wholePhrase(parts);
  records.set(r.id,r);order.push(r.id);
  latest=r;mainText=r.text;if(draftId===null||draftId===ev.phraseId){draftText="";draftId=null;}
  if(!r.held){
    if(continuous || !decision.owns || !output.getState().enabled)latestPublic=r.text;
    if(!closing&&!decision.owns)playRecord(r);
  }
  showPrediction("",!continuous&&decision.repair?"Review the words already heard.":"");
  traceEvent("reading",{kind:"final",phraseId:ev.phraseId,revision:ev.revision,captureStartMs:r.start*1000,captureEndMs:r.end*1000,availableAtMs:ev.readyAt,
    ...ev.timing,minSourceCropWidthPx:ev.minSourceCropWidthPx,activeMotionSeconds:ev.activeMotionSeconds,threadCount:ev.runtimeInfo?.threads,
    decodeCount:ev.decodeCount,wordCount:r.words.length,policy,decision:r.held?"review":"final"});
  el("caption-kind").textContent=continuous&&!r.held&&ev.reason==="pause"?"Sentence finished":r.why;
  el("delay").textContent=units(ev.latencyMs);showCaption();
  el("model-time").textContent=units(ev.timing?.modelMs??ev.inferenceMs);
  el("queue-time").textContent=units(ev.timing?.queueMs);
  appendTranscriptCard(r);
  detailHeldTurns.delete(ev.phraseId);
}
function closeIncompletePhrase(ev){
  incompleteTurns.delete(ev.phraseId);
  detailHeldTurns.delete(ev.phraseId);
  const parts=openTurns.get(ev.phraseId);
  if(!parts)return;
  openTurns.delete(ev.phraseId);
  const policy=mode();
  const r=wholePhrase(parts);r.revision=nextRevision(ev.phraseId);r.held=policy!=="continuous"||closing;
  r.signature=null;r.incomplete=true;
  r.why=r.held?"Incomplete phrase · review captured words":"Captured before the interruption";
  predictive.final({...ev,revision:r.revision,words:[],releaseText:"",continues:false,partialEnd:true,
    awaitingVoice:voiceSetup.awaitingVoice()},r.held,policy);
  records.set(r.id,r);order.push(r.id);latest=r;mainText=r.text;
  if(!r.held){r.autoReleased=true;latestPublic=r.text;}
  if(draftId===ev.phraseId){draftId=null;draftText="";}
  el("caption-kind").textContent=r.why;showCaption();appendTranscriptCard(r);
  traceEvent("reading",{kind:"final",phraseId:r.phraseId,revision:r.revision,captureStartMs:r.start*1000,
    captureEndMs:r.end*1000,availableAtMs:performance.now(),wordCount:r.words.length,policy:mode(),decision:r.held?"review":"partial"});
}
function appendTranscriptCard(r){
  r.startedText=startedBeforeFinal.get(r.phraseId)||"";
  startedBeforeFinal.delete(r.phraseId);
  el("history-empty").hidden=true;createCard(r);
  const limit=80;
  if(order.length>limit){
    const evict=order.findIndex(id=>id!==typedRecord?.id&&id!==editId&&id!==r.id&&!["Queued","Playing"].includes(records.get(id)?.audio));
    if(evict!==-1){const [id]=order.splice(evict,1);records.get(id)?.dom?.li.remove();records.delete(id);}
  }
  showTranscriptCount();
}
function showTranscriptCount(){
  el("history-empty").hidden=order.length>0;
  el("phrase-count").textContent=order.length?order.length+" recent phrase"+(order.length===1?"":"s"):"0 phrases";
}
function typedControls(){
  const text=el("typed-words").value.trim();
  const same=typedRecord?.text===text;
  el("typed-show").disabled=!text||(same&&latestPublic===text);
  el("typed-speak").disabled=!text||(same&&["Queued","Playing","Spoken"].includes(typedRecord.audio));
  el("typed-new").hidden=!typedRecord;
  el("typed-stop").hidden=!["Queued","Playing"].includes(typedRecord?.audio);
}
function editTyped(record){
  typedRecord=record;
  el("typed-reply").open=true;
  el("typed-words").value=record.text;
  el("typed-status").textContent="Changes stay private until you show or speak the edited reply.";
  typedControls();el("typed-words").focus();
}
function sendTyped(speak){
  const text=el("typed-words").value.trim();
  if(!text||text.length>500)return;
  if(speak&&!output.getState().enabled){
    el("typed-status").textContent="Enable your selected voice, then press Speak.";
    voiceSetup.open();return;
  }
  const existing=typedRecord&&records.has(typedRecord.id)?typedRecord:null;
  if(speak && existing?.text===text && ["Queued","Playing","Spoken"].includes(existing.audio))return;
  const id=existing?.id||uid();
  const r=existing||{id,phraseId:id,source:"typed",revision:0,confirmed:true,audio:""};
  const oldText=r.text,oldAudio=r.audio;
  if(oldText!==text){output.cancel(id);r.revision++;r.audio="";}
  r.text=text;r.endedAt=performance.now();
  if(speak&&!playRecord(r)){
    r.text=oldText;r.audio=oldText===text?oldAudio:"";
    el("typed-status").textContent="Voice could not queue this reply. Your draft is still here.";
    updateCard(r);return;
  }
  typedRecord=r;
  if(!existing){records.set(id,r);order.push(id);appendTranscriptCard(r);}
  latest=r;mainText=text;
  if(!speak)latestPublic=text;
  el("caption-kind").textContent="Typed reply";showCaption();updateCard(r);
  el("typed-status").textContent=speak?"Reply queued for speech.":"Caption shown.";
  traceEvent("reading",{kind:"typed",phraseId:id,revision:r.revision,availableAtMs:performance.now(),
    wordCount:text.split(/\s+/).length,policy:"manual",decision:speak?"speak":"show"});
  typedControls();
}
el("typed-show").onclick=()=>sendTyped(false);
el("typed-speak").onclick=()=>sendTyped(true);
function stopTyped(){
  if(typedRecord&&["Queued","Playing"].includes(typedRecord.audio)){
    const wasPlaying=typedRecord.audio==="Playing";
    typedRecord.revision++;output.cancel(typedRecord.id);
    typedRecord.audio=wasPlaying?"Playback interrupted":"";updateCard(typedRecord);
  }
}
el("typed-stop").onclick=()=>{stopTyped();el("typed-status").textContent="Voice stopped.";typedControls();};
el("typed-words").oninput=()=>{
  if(typedRecord?.text!==el("typed-words").value.trim())stopTyped();
  el("typed-status").textContent="Your draft is private until you show or speak it.";
  typedControls();
};
el("typed-new").onclick=()=>{
  typedRecord=null;el("typed-words").value="";el("typed-words").oninput();el("typed-words").focus();
};
if(location.hash==="#type" || (!location.hash && account?.mode==="typing")){
  el("typed-reply").open=true;
  el("typed-words").focus();
}
function drawTrace(value){
  traceValues.push(Number.isFinite(value)?Math.max(0,value):0);if(traceValues.length>80)traceValues.shift();
  const c=el("trace"),g=c.getContext("2d");g.clearRect(0,0,c.width,c.height);
  const floor=c.height-5,scale=Math.max(8,...traceValues)*1.08;
  g.strokeStyle="#a6bca6";g.beginPath();g.moveTo(0,floor);g.lineTo(c.width,floor);g.stroke();
  g.strokeStyle="#267455";g.lineWidth=2;g.beginPath();
  traceValues.forEach((n,i)=>{const x=(80-traceValues.length+i)*c.width/80,y=floor-(floor-4)*Math.min(1,n/scale);if(!i)g.moveTo(x,y);else g.lineTo(x,y);});
  g.stroke();
}
function frame(m){
  predictive.limitMovement(m.tracked&&m.active&&m.motionRecent);
  const now=performance.now();if(now-lastTraceTime<95)return;lastTraceTime=now;
  if(phase==="running" && m.active){
    const status=m.resting?"Mouth resting":"Reading live";
    if(el("capture-state").textContent!==status)el("capture-state").textContent=status;
  }
  el("cam-empty").hidden=true;el("face-label").hidden=false;el("video-state").textContent="On";
  el("face-label").textContent=m.tracked?"Face tracked":"Looking for one face";
  el("fps").textContent=Number.isFinite(m.fps)?m.fps.toFixed(1)+" fps":"—";
  el("tracked").textContent=Number.isFinite(m.coverage)?Math.round(m.coverage*100)+"%":"—";
  el("motion-val").textContent=m.tracked&&Number.isFinite(m.motion)?m.motion.toFixed(1):"—";drawTrace(m.motion);
}
function openEdit(id){
  const r=records.get(id);if(!r)return;
  wordRepair.close();
  pauseForEdit(r);
  editId=id;el("raw-words").textContent=r.blankReading?"No words from the sentence reader.":r.raw;
  el("personal-choice").hidden=!r.match&&!r.alternatives?.length;
  if(r.match)el("personal-choice").textContent="Personal match · "+r.match.text+" · "+r.match.support+" similar saved takes";
  else if(r.alternatives?.length)el("personal-choice").textContent="Possible readings · "+r.alternatives.join(" · ");
  el("revision").value=r.text;el("save-example").disabled=!r.signature;
  const choices=el("alternative-actions");choices.replaceChildren();
  for(const wording of r.alternateTexts||[]){
    const button=document.createElement("button");
    button.type="button";button.className="outline";button.textContent="Use “"+wording+"”";
    button.onclick=()=>{el("revision").value=wording;el("revision").focus();el("edit-note").textContent="Review the wording, then confirm.";};
    choices.append(button);
  }
  for(const change of (r.wordChanges||[]).slice(0,8)){
    if(change.alternative?.includes("�"))continue;
    const at=change.raw?r.words.findIndex(w=>w.text===change.raw && Math.abs((w.start+w.end)/2-change.at)<0.26):
      r.words.filter(w=>(w.start+w.end)/2<=change.at).length;
    if(at<0)continue;
    const button=document.createElement("button");button.type="button";button.className="outline";
    button.textContent=change.raw?(change.alternative?"Replace "+change.raw+" with "+change.alternative:"Remove "+change.raw):"Insert "+change.alternative;
    button.onclick=()=>{
      const field=el("revision"),words=field.value.trim().split(/\s+/);
      if(words.length!==r.words.length||(change.raw&&words[at]?.toLowerCase()!==change.raw.toLowerCase())){
        el("edit-note").textContent="This position has been edited. You can type the wording you want.";field.focus();return;
      }
      words.splice(at,change.raw?1:0,...(change.alternative?[change.alternative]:[]));
      field.value=words.join(" ");el("edit-note").textContent="Review the changed wording, then confirm.";field.focus();
    };
    choices.append(button);
  }
  choices.hidden=!choices.childElementCount;
  el("save-example").checked=false;
  el("edit-info").textContent=r.signature?"Saving teaches only this labelled movement on this device.":r.incomplete?"You can correct the captured part of this phrase.":r.multiWindow?"You can edit this entire phrase. Teaching needs a single captured movement sample.":"This clip has too little usable movement for a personal example.";
  el("edit-note").textContent="";
  el("say-edit").disabled=!output.getState().enabled;
  el("edit").showModal();
}
function applyEdit(speak){
  const r=records.get(editId),text=el("revision").value.trim();if(!r||!text){el("edit-note").textContent="Enter the words you meant.";return;}
  const teach=el("save-example").checked&&Boolean(r.signature);
  if(teach&&text.length>280){el("edit-note").textContent="Use 280 characters or fewer for a saved phrase.";return;}
  confirmReading(r,text,{speak,teach});
  el("edit").close();
}
function correctionAudio(startedText,text,changedIndex){
  if(!startedText)return text;
  const started=wordSpans(startedText),edited=wordSpans(text);
  const normalize=word=>word.normalize("NFKC").toLowerCase().replaceAll("’","'");
  let same=0;
  while(same<Math.min(started.length,edited.length) &&
    normalize(started[same].word)===normalize(edited[same].word))same++;
  if(same===edited.length)return "";
  // If the disputed word was already in a started audio job, give its
  // replacement and any as-yet unsounded tail. The caption retains all words.
  if(changedIndex===same && same<started.length){
    const tail=edited[started.length];
    return edited[same].word+(tail?" "+text.slice(tail.start):"");
  }
  return same===0?text:text.slice(edited[same].start);
}
function confirmReading(r,text,{speak=false,teach=false,index}){
  const previous=r.text,wasPlayed=Boolean(r.startedText);
  const spokenText=speak?correctionAudio(r.startedText,text,index):"";
  if(previous!==text||speak)output.cancel(r.id);
  r.text=text;r.revision=nextRevision(r.phraseId);r.confirmed=true;r.held=false;r.why="Confirmed";
  if(previous!==text)r.audio=wasPlayed?"Edited after audio":"";
  if(teach){
    el("learn-opt").checked=true;try{localStorage.setItem(prefKey,"true");}catch{}
    r.taught=learner.learn(r.id,r.signature,text);
    if(!r.taught)notice("Caption corrected. This repeated or unusable capture did not add an example.");
  }else if(previous!==text&&r.taught){learner.remove(r.id);r.taught=false;}
  const queued=spokenText && playRecord(r,false,spokenText);
  if(spokenText&&!queued)setAudioStatus("Caption updated. Use Speak in the transcript to retry audio.");
  else if(speak&&!spokenText)setAudioStatus("Caption updated. These words already started playing.");
  latestPublic=text;
  if(r===latest){mainText=text;el("caption-kind").textContent="Confirmed by you";}
  showCaption();
  traceEvent("decision",{kind:"manual-release",phraseId:r.phraseId,revision:r.revision,releaseKind:"confirmed",
    policy:mode(),decision:queued?"speak":"show",wordCount:text.split(/\s+/).length});
  updateCard(r);reconcilePersonalReadings();trainingPanel();
}
el("apply").onclick=()=>applyEdit(false);el("say-edit").onclick=()=>applyEdit(true);
el("edit").addEventListener("close",()=>{editId=null;});
function renderExamples(){
  const list=el("stored");list.replaceChildren();
  const samples=learner.examples();el("erase").hidden=!samples.length;el("erase").disabled=removingExamples;
  if(!samples.length){el("examples-note").textContent="No examples saved on this device.";return;}
  for(const sample of samples){
    const li=document.createElement("li"),label=document.createElement("span"),btn=document.createElement("button");
    li.className="saved";label.textContent=sample.text;btn.className="text";btn.textContent="Remove";btn.disabled=removingExamples;
    btn.onclick=()=>removeExamples(sample);
    li.append(label,btn);list.append(li);
  }
}
async function removeExamples(sample){
  if(removingExamples)return;
  removingExamples=true;renderExamples();
  let message="";
  try{
    if(account && (!sample||sample.source==="calibration")){
      ++calibrationRequest;
      const path=sample?"/"+encodeURIComponent(sample.id):"";
      const result=await accountExamples(path,"DELETE");
      ++calibrationRequest;
      if(result.account.mode!==calibrationMode){calibrationMode=result.account.mode;loadLearningPreference();}
      calibrationSamples=sample?calibrationSamples.filter(s=>s.id!==sample.id):[];
      learner.setCalibration(calibrationSamples);
      calibrationError="";
      try{localStorage.setItem(calibrationChangedKey,crypto.randomUUID());}catch{}
      // Another Live tab may have removed a different take during this request.
      await refreshCalibration();
    }
    if(sample){if(sample.source!=="calibration")learner.remove(sample.id);}
    else learner.clear();
    reconcilePersonalReadings();
  }catch(error){message=error.message||"Could not remove this example. Retry.";}
  finally{
    removingExamples=false;clearing=false;el("erase").textContent="Remove all examples";el("examples-note").textContent="";
    renderExamples();trainingPanel();
    if(message)el("examples-note").textContent=message;
  }
}
el("manage").onclick=()=>{clearing=false;el("erase").textContent="Remove all examples";el("examples-note").textContent="";renderExamples();el("examples").showModal();if(calibrationError)void refreshCalibration();};
el("erase").onclick=()=>{
  if(!clearing){clearing=true;el("erase").textContent="Confirm removal";el("examples-note").textContent=account?"This deletes your saved calibration readings and examples taught in this browser.":"This deletes the saved examples from this browser.";return;}
  void removeExamples();
};
function openAudience(){
  showCaption();el("projector").hidden=false;el("main").inert=true;document.querySelector(".mast").inert=true;el("back").focus();
}
function closeAudience(){
  el("projector").hidden=true;el("main").inert=false;document.querySelector(".mast").inert=false;
  if(document.fullscreenElement)document.exitFullscreen().catch(()=>{});
  el("audience").focus();
}
el("audience").onclick=openAudience;el("back").onclick=closeAudience;
if(window.documentPictureInPicture?.requestWindow){
  el("float").hidden=false;
  el("float").onclick=async()=>{
    if(floating&&!floating.win.closed){floating.win.close();return;}
    try{
      const win=await window.documentPictureInPicture.requestWindow({width:450,height:180});
      const doc=win.document;doc.title="Rentak captions";
      const style=doc.createElement("style");
      style.textContent="body{margin:0;padding:15px 20px;background:#122f26;color:#f3f7e8;font:500 25px/1.24 Georgia,serif;overflow-wrap:anywhere}p{margin:0 0 6px}.draft{color:#b9d891;font:italic 18px/1.25 Georgia,serif}";
      doc.head.append(style);const final=doc.createElement("p"),draft=doc.createElement("p");draft.className="draft";final.setAttribute("aria-live","polite");
      doc.body.append(final,draft);floating={win,final,draft};el("float").textContent="Close floating captions";showCaption();
      win.addEventListener("pagehide",()=>{if(floating?.win===win)floating=null;el("float").textContent="Float captions";},{once:true});
    }catch(e){notice("Floating captions could not open in this browser. Audience view is available.",true);}
  };
}
if(!el("projector").requestFullscreen)el("full").hidden=true;
el("full").onclick=()=>{if(document.fullscreenElement)document.exitFullscreen().catch(()=>{});else el("projector").requestFullscreen().catch(()=>{});};
document.addEventListener("keydown",event=>{
  if(el("projector").hidden)return;
  if(event.key==="Escape"){
    event.preventDefault();closeAudience();return;
  }
  if(event.key!=="Tab")return;
  const first=el("back"),last=el("full").hidden?first:el("full");
  if(document.activeElement===(event.shiftKey?first:last)){
    event.preventDefault();
    (event.shiftKey?last:first).focus();
  }
});
async function start(){
  if(!["idle","error"].includes(phase))return;
  wordRepair.close();repairCapture.reset();startedBeforeFinal.clear();
  warmConversationCorpus();
  if (sessionCorpus !== availableCorpus) { sessionCorpus = availableCorpus; refreshPredictor(); }
  const continueTyped=order.length>0&&order.every(id=>records.get(id)?.source==="typed");
  if(!continueTyped)output.cancelAll();
  voiceSetup.startSession();
  predictive.reset();openTurns.clear();incompleteTurns.clear();detailHeldTurns.clear();readingRevisions.clear();firstCaptionTurns.clear();voiceOnsets.clear();showPrediction();
  const token=++run;reader?.dispose?.();closing=false;phase="loading";notes="";errorAt=0;traceValues=[];stageControls();
  if(!continueTyped){
    el("history").replaceChildren();records.clear();order.length=0;el("history-empty").hidden=false;el("phrase-count").textContent="0 phrases";
    mainText="";latestPublic="";latest=null;typedRecord=null;typedControls();el("caption-kind").textContent="Awaiting first phrase";
  }
  draftText="";draftId=null;showCaption();
  for(const id of ["fps","tracked","first-caption","first-voice","delay","voice-delay","motion-val","ready-time","model-time","queue-time","reader-runtime"])el(id).textContent="—";
  const startTime=performance.now();
  let previousPreview=null;
  notice("Preparing the reader and camera. Wait for Reading live before mouthing.");
  const current=createLiveReader({video:el("cam"),
    deferCamera:()=>window.rentakReplay?.hasClip()===true,
    rewindReplay:signal=>window.rentakReplay?.rewindForCapture?.(signal),
    // Drafts already get approximate visual rivals. Reserve exact alignment
    // and contextual reranking for quiet endpoints and committed intervals.
    needsAlternatives:()=>mode()==="predictive",
    continuousReading:()=>mode()==="continuous",
    needsBlankReading:()=>learnEnabled()&&learner.stats().samples>=2,
    phrasePause:()=>Number(el("phrase-pause").value),
    openCamera:options=>window.rentakReplay?.openCamera(options,cameraInput.acquire) ?? cameraInput.acquire(options),
    onStatus:s=>{
      if(token!==run)return;
      phase=s.state;
      if(phase==="error")voiceSetup.endSession();
      if(phase==="idle")voiceSetup.endSession({drain:true});
      if(["error","idle","hidden","stalled","tracking","draining","backpressure"].includes(phase)){
        repairCapture.fail(null,"Camera reading interrupted. Try again or type the word.");
      }
      if(["error","hidden","backpressure","stalled","tracking"].includes(phase)) {
        if(mode()==="continuous")predictive.pauseOpen();
        else predictive.pause();
        showPrediction();
      }
      if(phase==="draining")predictive.limitMovement(false);
      if(s.state==="idle"||s.state==="error")closing=false;
      stageControls();
      if(s.previewReady){el("cam-empty").hidden=true;el("video-state").textContent="Preview";}
      showRuntime(s.runtimeInfo);
      if(el("ready-time").textContent==="—" && (s.state==="running"||s.state==="ready") && (s.readerReady||s.capturing)){
        const startupMs=performance.now()-startTime;
        el("ready-time").textContent=units(startupMs);
        traceEvent("timing",{kind:"reader-ready",startupMs,threadCount:s.runtimeInfo?.threads});
      }
      if(s.state==="error"||!errorAt||performance.now()-errorAt>3200)notice(s.message||"",s.state==="error"||s.state==="backpressure");
    },
    onFrame:m=>{if(token===run)frame(m);},
    onPhraseStart:e=>{
      if(token!==run)return;
      repairCapture.start(e);
      wordRepair.refresh();
    },
    onDetailHold:id=>{
      if(token!==run)return;
      if(repairCapture.owns(id)){
        repairCapture.fail(id,"Move closer to the camera and try the word again.");
        return;
      }
      detailHeldTurns.add(id);predictive.pause(id);
      showPrediction("",mode()==="continuous"?"Move closer for a clearer reading.":detailHoldMessage);
      if(detailHeldTurns.size>100)detailHeldTurns.delete(detailHeldTurns.values().next().value);
      if(mode()==="continuous")return;
      for(const r of records.values()){
        if(r.phraseId===id&&!r.confirmed&&r.source!=="typed"&&["Queued","Playing"].includes(r.audio)){
          const wasPlaying=r.audio==="Playing";
          output.cancel(r.id);r.held=true;r.audio=wasPlaying?"Audio interrupted":"";r.why=detailHoldMessage;updateCard(r);
        }
      }
    },
    onDraft:m=>{
      if(token!==run||closing||repairCapture.owns(m.phraseId))return;
      rememberOnset(m);
      m.revision=nextRevision(m.phraseId);
      const policy=mode();
      const visible=policy==="predictive"?m.words:previewWords(m,previousPreview);
      previousPreview={phraseId:m.phraseId,windowStart:m.windowStart,end:m.end,words:m.words};
      if(m.evidenceOnly){
        if(mode()==="continuous"&&!m.detailHold&&!incompleteTurns.has(m.phraseId))predictive.draft(m,"continuous");
        return;
      }
      const parts=openTurns.get(m.phraseId)||[];
      draftId=m.phraseId;draftText=[...parts.map(p=>p.text),...visible.map(word=>word.text)].join(" ");
      showCaption();markFirstCaption({...m,text:draftText});
      const detailHold=m.detailHold||detailHeldTurns.has(m.phraseId);
      if(detailHold){predictive.pause(m.phraseId);showPrediction("",policy==="continuous"?"Move closer for a clearer reading.":detailHoldMessage);}
      const decision=detailHold||incompleteTurns.has(m.phraseId)||parts.some(p=>p.held)?null:predictive.draft(m,policy);
      if(decision) {
        const suggestions=policy==="predictive"?decision.suggestion.ranked.filter(x=>x.word!=="<end>").slice(0,3).map(x=>x.word):[];
        showPrediction(suggestions.length ? "Possible next "+(suggestions.length===1?"word":"words")+" · "+suggestions.join(", ") : "",
          decision.repair?"Earlier audio differs. Check the final words.":"");
      }
      traceEvent("reading",{kind:"draft",phraseId:m.phraseId,revision:m.revision,wordCount:m.words.length,captureStartMs:m.start*1000,captureEndMs:m.end*1000,
        availableAtMs:performance.now(),policy,decision:detailHold?"small image · review":decision?.reason||"waiting",releaseKind:decision?.words.length>decision?.observed?"forecast":"observed"});
    },
    onFinal:e=>{
      if(token!==run)return;
      if(repairCapture.owns(e.phraseId)){
        if(e.continues||e.detailHold||e.boundaryUncertain||e.staleFinal){
          repairCapture.fail(e.phraseId,"Try one short, clearly tracked word.");
        }else{
          repairCapture.candidate(e.phraseId,finalCaptionDisposition(e).text);
        }
        return;
      }
      rememberOnset(e);e.revision=nextRevision(e.phraseId);finishPhrase(e);markFirstCaption(e);
    },
    onBlankReading:e=>{
      if(token!==run||closing)return false;
      const match=learnEnabled()&&e.signature?learner.suggest(e.signature):null;
      if(repairCapture.owns(e.phraseId)){
        repairCapture.candidate(e.phraseId,match?.text||"");
        return true;
      }
      if(!match||openTurns.has(e.phraseId)||incompleteTurns.has(e.phraseId)||detailHeldTurns.has(e.phraseId))return false;
      rememberOnset(e);e.revision=nextRevision(e.phraseId);
      finishPhrase(e,match);markFirstCaption({...e,text:match.text});
      return true;
    },
    onPhraseEnd:e=>{
      if(token!==run)return;
      if(!repairCapture.end(e))closeIncompletePhrase(e);
      predictive.endPhrase(e.phraseId);
      startedBeforeFinal.delete(e.phraseId);wordRepair.refresh();
    },
    onDrop:e=>{if(token!==run)return;
      if(repairCapture.owns(e.phraseId)){repairCapture.fail(e.phraseId,"The word could not be read. Try again or type it.");return;}
      if(e.phraseId){incompleteTurns.add(e.phraseId);predictive.pause(e.phraseId);}
      else if(mode()==="continuous")predictive.pauseOpen();
      else predictive.pause();
      showPrediction();
      traceEvent("reading",{kind:"drop",phraseId:e.phraseId,policy:mode(),captureStartMs:e.start*1000,captureEndMs:e.end*1000,availableAtMs:performance.now(),decision:e.kind});if(e.phraseId===draftId||e.phraseId==null){draftText="";draftId=null;showCaption();}notes=e.reason||"Could not read this movement.";errorAt=performance.now();notice(notes,true);
      el("capture-gap").hidden=false;el("capture-gap").textContent="Last capture issue · "+notes;}
  });
  reader=current;el("capture-gap").hidden=true;
  try{await current.start();}
  catch(e){if(token===run){voiceSetup.endSession();current.dispose?.();phase="error";stageControls();notice(e.message||"The reader could not start.",true);}}
}
el("start").onclick=start;
el("stop").onclick=()=>{
  voiceSetup.endSession();
  repairCapture.fail(null,"The session ended. You can still type the replacement.");
  closing=true;predictive.pause();showPrediction();output.stop();
  if(phase==="loading"){++run;reader?.dispose?.();reader=null;phase="idle";closing=false;stageControls();notice("Start cancelled. The camera is off.");return;}
  phase="draining";stageControls();reader?.stop();
};
el("flush").onclick=()=>reader?.flush();
// End of a local replay drains final recognition and approved audio. The user's
// End session button still interrupts voice immediately.
window.addEventListener("rentak:source-ended",()=>{if(!closing)reader?.stop();});
window.addEventListener("pagehide",()=>{++run;voiceSetup.endSession();wordRepair.close();repairCapture.reset();predictive.reset();reader?.dispose?.();output.close();floating?.win.close();});
trainingPanel();stageControls();drawTrace(0);warmConversationCorpus();

