"use strict";
const defaultWords=freshDefaultCues();
const STORE="silent-speech.recognition.v2";
function readStore(type,key,def){try{const a=window[type].getItem(rentakStorageKey(key));return a?JSON.parse(a):def;}catch{return def;}}
const safeId=id=>typeof id==="string"&&/^[A-Za-z0-9_-]{1,80}$/.test(id)&&!["__proto__","constructor","prototype"].includes(id);
const loanActive=()=>readStore("sessionStorage","silent-speech.wireframe.loan.v1",false)===true;
const personalWords=()=>{const p=readStore("localStorage","silent-speech.wireframe.personal.v1",null);
  return (Array.isArray(p?.phrases)?p.phrases:defaultWords).filter(w=>safeId(w.id)&&typeof w.cue==="string"&&typeof w.message==="string"&&!w.tapOnly);};
let words=loanActive()?[]:personalWords(), view="recognize",source="example",mode="mesh",sample="kopi",feature=0,teaching=words[0]?.id||"",last=null;
let saved=readStore("localStorage",STORE,null), storageWarning="", testSession=null, opening=false,capture=null,captureTimer=null,cameraHint="";
let samplePoint=18,lastReadAt=-Infinity,sensorReading=null;
let quickMode=false,cachedModel=null;
function newData(){return {mesh:{},patch:{},logs:[],preferred:"mesh"};}
let data=newData();
if(saved&&typeof saved==="object"&&!loanActive()){
  if(saved.preferred==="patch"){mode="patch";data.preferred=mode;}
  for(const m of ["mesh","patch"])for(const w of words){
    const p=saved[m]?.[w.id];
    if(p?.cue===w.cue&&Array.isArray(p.takes))data[m][w.id]={cue:w.cue,takes:p.takes.filter(t=>SpeechMatch.validTrace(t,m)).slice(-12)};
  }
  if(Array.isArray(saved.logs))data.logs=saved.logs.filter(r=>r&&typeof r.run==="string"&&typeof r.expect==="string"&&typeof r.state==="string"&&typeof r.mode==="string"&&Number.isFinite(r.ms)).slice(-1200);
}
saved=null;
function persist(){
  if(loanActive())return;
  try{localStorage.setItem(rentakStorageKey(STORE),JSON.stringify(data));storageWarning="";}catch{storageWarning="This browser could not save your data. It will last only in this tab.";}
}
function note(txt=""){byId("note").textContent=[txt,storageWarning].filter(Boolean).join(" ");byId("note").hidden=!byId("note").textContent;}
function modeName(){return SpeechMatch.modes[mode].name;}
function takesFor(id){return data[mode][id]?.takes||[];}
function bank(){return Object.fromEntries(words.map(w=>[w.id,takesFor(w.id)]));}
function eligible(){return words.filter(w=>takesFor(w.id).length>=SpeechMatch.MIN_TAKES);}
function readyToRecognize(){return eligible().length>=(quickMode?1:2);}
function trainedModel(){return cachedModel??=SpeechMatch.modelFrom(bank());}
function cueName(id){return (source==="example"?defaultWords:words).find(w=>w.id===id)?.cue||testSession?.names?.[id]||id;}
function testDone(){return !!testSession&&testSession.rows.length>=testSession.deck.length;}
function promptText(id){return id==="@unknown"?"Mouth a word outside your trained list.":id==="@rest"?"Hold still. Do not mouth a word.":`Silently mouth “${testSession?.names[id]||cueName(id)}”.`;}
function cameraState(message,stopped=false){
  note(message);
  if(stopped){opening=false;abortCapture();last=null;render();}
}
const camera=new SilentCamera(byId("camera-feed"),frame=>{
  cameraHint=frame.reason;
  sensorReading=frame.v;
  if(frame.t-lastReadAt>160){updateReadings();lastReadAt=frame.t;}
  if(!capture)byId("feed-status").textContent=frame.reason;
  else {
    capture.frames.push(frame);
    const elapsed=frame.t-capture.start,caption=elapsed<440?"Hold still":elapsed<2090?"Mouth it now":"Relax";
    if(byId("phase").textContent!==caption)byId("phase").textContent=caption;
    byId("capture-progress").firstElementChild.style.width=Math.min(100,100*elapsed/2550)+"%";
    if(capture.quick && SpeechMatch.quickEndpoint(capture.frames,capture.mode))finishCapture();
  }
},cameraState);
function score(frames,m,model,allowSingle=false){
  const t=performance.now(),prep=SpeechMatch.prepare(frames,m),result=SpeechMatch.classify(prep,model,{allowSingle});
  return {frames,mode:m,prep,result,latency:performance.now()-t};
}
function synthetic(){
  if(!["kopi","repeat","wait","ambiguous","unknown","still"].includes(sample))sample="kopi";
  last=score(CueExamples.frames(sample),"mesh",SpeechMatch.modelFrom(CueExamples.bank()));
}
function abortCapture(){
  capture=null;clearTimeout(captureTimer);byId("phase").textContent="";byId("capture-progress").hidden=true;
}
let powerRequest=0;
let refreshCameras=()=>{};
import("./camera-picker.js").then(({bindCameraPicker})=>{refreshCameras=bindCameraPicker(byId("cue-camera"));}).catch(()=>{});
byId("cue-camera").onchange=()=>{stopCamera();render();note("Camera selected. Press Start camera to connect.");};
function stopCamera(){++powerRequest;abortCapture();camera.stop();opening=false;cameraHint="";sensorReading=null;lastReadAt=-Infinity;}
function startCapture(){
  if(!camera.active||capture||view==="method")return;
  const kind=view;
  if(kind==="test"&&(!testSession||testDone()||testSession.mode!==mode))return;
  if(kind==="recognize"&&!readyToRecognize())return;
  if(kind==="teach"&&(!words.some(w=>w.id===teaching)||takesFor(teaching).length>=12))return;
  // Freeze reference traces before recording. The test label is never passed to the matcher.
  const model=kind==="test"?testSession.model:kind==="recognize"?trainedModel():[];
  capture={frames:[],mode,kind,start:performance.now(),model,teaching,quick:quickMode&&kind!=="test"};note("");last=null;render();
  byId("phase").textContent="Hold still";byId("capture-progress").hidden=false;byId("capture-progress").firstElementChild.style.width="0";
  captureTimer=setTimeout(finishCapture,2550);
}
function finishCapture(){
  const c=capture;if(!c)return;abortCapture();
  last=score(c.frames,c.mode,c.model,c.quick&&c.kind==="recognize");
  if(c.kind==="teach"){
    const w=words.find(w=>w.id===c.teaching);
    if(!last.prep.ok)note(`Take discarded. ${last.prep.reason}`);
    else if(w){
      const p=data[c.mode][w.id]||{cue:w.cue,takes:[]};
      if(c.quick && p.takes.some(t=>Math.abs(t.ms-last.prep.trace.ms)<0.001&&t.seq.every((row,i)=>row.every((v,k)=>Math.abs(v-last.prep.trace.seq[i][k])<1e-8)))){
        note("That take repeats an existing trace exactly. Record a fresh movement.");render();return;
      }
      p.takes.push(last.prep.trace);data[c.mode][w.id]=p;cachedModel=null;persist();
      note(`Saved take ${p.takes.length} for “${w.cue}”.${p.takes.length===3?" This cue is ready to recognize.":""}`);
    }
  }else if(c.kind==="test"&&testSession){
    const expect=testSession.deck[testSession.rows.length],r=last.result;
    const row={run:testSession.id,at:new Date().toISOString(),mode:c.mode,expect,guess:r.ranks[0]?.id||"",state:r.state,
      ms:last.latency,gap:Number.isFinite(r.gap)?r.gap:null,d:r.ranks[0]?.d??null,frames:last.prep.stats.total,usable:last.prep.stats.valid};
    testSession.rows.push(row);data.logs.push(row);data.logs=data.logs.slice(-1200);persist();
    note(testDone()?"Blind test complete. Results below include every attempted trial.":"Trial scored. Check the result, then record the next prompt.");
  }else note(last.result.state==="match"?"A word was suggested. Review the saved message before sharing it.":"");
  render();
}
async function power(){
  if(camera.active||opening){stopCamera();render();note("Camera off. You can choose a camera and start again.");return;}
  if(loanActive()){location.replace("communication.html#speak");return;}
  const token=++powerRequest;opening=true;renderInput();
  try{const done=await camera.start(mode,byId("cue-camera").value);if(done&&token===powerRequest){void refreshCameras();note(mode==="patch"?"Place your mouth inside the box before every take.":"Face tracker ready.");}}
  catch(e){if(token===powerRequest)note(e.message);}
  finally{if(token===powerRequest){opening=false;renderInput();}}
}
function setView(name,push=true){
  if(!["recognize","teach","test","method"].includes(name))name="recognize";
  if(name==="test"||name==="method")quickMode=false;
  abortCapture();view=name;feature=0;last=null;note("");
  if(name==="method"){stopCamera();}
  if(["teach","test"].includes(name))source="live";
  if(source==="example"&&name==="recognize")synthetic();
  const hash=quickMode?"#quick-"+name:"#"+name;
  if(push&&location.hash!==hash)history.pushState(null,"",hash);
  render();
}
function useSource(value){
  abortCapture();source=value;last=null;note("");
  if(value==="example"){stopCamera();synthetic();}
  render();
}
function startTest(){
  if(eligible().length<2||capture)return;
  const eligibleWords=eligible(),keys=eligibleWords.map(w=>w.id),deck=[];
  keys.forEach(k=>deck.push(k,k));deck.push("@unknown","@unknown","@rest","@rest");
  for(let i=deck.length-1;i>0;i--){const v=new Uint32Array(1);crypto.getRandomValues(v);const j=v[0]%(i+1);[deck[i],deck[j]]=[deck[j],deck[i]];}
  const refBank=JSON.parse(JSON.stringify(bank()));
  testSession={id:new Date().toISOString(),mode,model:SpeechMatch.modelFrom(refBank),deck,rows:[],names:Object.fromEntries(eligibleWords.map(w=>[w.id,w.cue]))};
  last=null;note("References are frozen for this run. An observer may privately show the prompt to the person mouthing it.");render();
}
const countWhere=(a,fn)=>a.filter(fn).length;
const ratio=(n,d)=>d?`${pct(n/d)} (${n}/${d})`:"— (0/0)";
function renderTest(){
  const board=byId("tests"),previous=byId("csv-panel");if(previous?.dataset.url)URL.revokeObjectURL(previous.dataset.url);if(view!=="test"){board.replaceChildren();return;}
  const rows=testSession?.rows||[],known=rows.filter(r=>!r.expect.startsWith("@")),unknown=rows.filter(r=>r.expect==="@unknown"),rests=rows.filter(r=>r.expect==="@rest");
  const accepts=rows.filter(r=>r.state==="match"),right=countWhere(known,r=>r.state==="match"&&r.guess===r.expect);
  const keys=testSession?Object.keys(testSession.names):[],getName=id=>testSession?.names[id]||id;
  const headings=keys.concat("@reject");
  const matrix=(keys.length&&rows.length)?`<details open><summary>Confusion matrix</summary><div class="scroll-table"><table class="result-table"><thead><tr><th>Prompt / decision</th>${headings.map(c=>`<th>${c==="@reject"?"No decision":escText(getName(c))}</th>`).join("")}</tr></thead><tbody>${keys.concat("@unknown","@rest").map(e=>`<tr><th>${e==="@unknown"?"Other word":e==="@rest"?"Still":escText(getName(e))}</th>${headings.map(c=>`<td>${countWhere(rows,r=>r.expect===e&&(c==="@reject"?r.state!=="match":r.state==="match"&&r.guess===c))}</td>`).join("")}</tr>`).join("")}</tbody></table></div></details>`:"";
  board.innerHTML=`<div class="card testpanel"><div class="cardhead"><h2>Blind-test scorecard</h2><span class="label">${testSession?`${rows.length} / ${testSession.deck.length} trials`:"No run started"}</span></div><div class="test-stats">${stat("Correct known cues",ratio(right,known.length),"rejects count as missed")}${stat("Correct among accepted",ratio(right,accepts.length),"all prompted trial types")}${stat("Known-cue coverage",ratio(countWhere(known,r=>r.state==="match"),known.length),"known cues that got a match")}${stat("Unknown false accepts",ratio(countWhere(unknown,r=>r.state==="match"),unknown.length),"untrained words called known")}</div><p class="helper">Stillness falsely accepted: ${ratio(countWhere(rests,r=>r.state==="match"),rests.length)}. Median processing time: ${rows.length?fixed(SpeechMatch.median(rows.map(r=>r.ms)),1)+" ms":"—"}. Each run uses two fresh takes per trained cue, two unfamiliar words and two still trials.</p>${matrix}<div class="buttons">${testSession&&!testDone()?labButton("end-test","End this run","btn"):""}${labButton("export-log","Download all trial results (CSV)","btn",!data.logs.length)}</div><p class="helper">The scorecard shows this run. The download includes ${data.logs.length} saved real-camera trials across runs with tracking method, run ID and timestamp. Example traces are excluded.</p><div id="csv-panel" hidden><p><a download="silent-cue-trials.csv">Save CSV file</a></p><label class="field">Copyable trial data<textarea readonly rows="4" spellcheck="false"></textarea></label></div></div>`;
}
function exportLogs(){
  if(!data.logs.length)return;
  const keys=["run","at","mode","expect","guess","state","ms","gap","d","frames","usable"],quote=x=>'"'+String(x??"").replace(/^[=+\-@]/,"'$&").replaceAll('"','""')+'"';
  const csv=[keys,...data.logs.map(r=>keys.map(k=>r[k]))].map(row=>row.map(quote).join(",")).join("\r\n");
  const panel=byId("csv-panel");
  if(panel.dataset.url)URL.revokeObjectURL(panel.dataset.url);
  const url=URL.createObjectURL(new Blob([csv],{type:"text/csv;charset=utf-8"}));
  panel.hidden=false;panel.dataset.url=url;panel.querySelector("textarea").value=csv;
  const a=panel.querySelector("a");a.href=url;a.download="silent-cue-trials.csv";a.click();
}
function render(){renderHeader();if(view!=="method"){renderInput();renderDecision();renderTraces();}renderTest();}
function switchTracking(m){
  if(!SpeechMatch.modes[m]||m===mode)return;
  if(testSession&&!testDone()&&testSession.rows.length<testSession.deck.length){note("Finish the current blind test with the same tracking method. You can also end the run below.");renderInput();return;}
  stopCamera();mode=m;cachedModel=null;data.preferred=m;persist();last=null;testSession=null;note("This tracking method uses its own training set.");render();
}
document.addEventListener("click",e=>{
  const b=e.target.closest("button");if(!b||b.disabled)return;
  if(b.dataset.view){setView(b.dataset.view);return;}
  if(b.dataset.share&&source==="live"&&view==="recognize"&&last&&["match","ambiguous","candidate"].includes(last.result.state)){
    const options=last.result.ranks.slice(0,last.result.state==="ambiguous"?2:1);
    if(!options.some(w=>w.id===b.dataset.share))return;
    const k=last.result.state==="match"?"matched":last.result.state==="candidate"?"singlecue":"chosen";
    stopCamera();location.href="communication.html#"+k+"="+encodeURIComponent(b.dataset.share);return;
  }
  switch(b.id){
    case "example-mode":useSource("example");break;
    case "live-mode":useSource("live");break;
    case "use-own":useSource("live");void power();break;
    case "power":void power();break;
    case "record":startCapture();break;
    case "teach-short":case "teach-empty":setView("teach");break;
    case "try-live":setView("recognize");break;
    case "begin-test":startTest();break;
    case "end-test":testSession=null;abortCapture();last=null;note("Run ended. Individual trial results remain in the CSV.");render();break;
    case "export-log":exportLogs();break;
    case "clear-open":byId("confirm-clear").showModal();break;
    case "keep-data":byId("confirm-clear").close();break;
    case "clear-data":data=newData();data.preferred=mode;testSession=null;cachedModel=null;last=null;abortCapture();persist();byId("confirm-clear").close();note("Recognizer data cleared on this browser.");render();break;
  }
});
byId("add-cue-form").addEventListener("submit",event=>{
  event.preventDefault();
  if(view!=="teach"||capture||loanActive())return;
  try {
    const entry=saveCueForTraining(localStorage,byId("new-cue-word").value,byId("new-cue-text").value);
    words=personalWords();teaching=entry.id;cachedModel=null;last=null;
    byId("add-cue-form").reset();render();
    byId("add-cue-note").textContent="Selected “"+entry.cue+"”.";
    note("Ready to teach “"+entry.cue+"”. Start the camera, then record three separate takes.");
    byId(camera.active?"record":"power").focus();
  } catch(error) {
    byId("add-cue-note").textContent=error instanceof SyntaxError || error.name==="QuotaExceededError" || error.name==="SecurityError"?"The phrasebook could not be saved in this browser.":error.message;
  }
});
document.addEventListener("change",e=>{
  const t=e.target;
  if(t.id==="tracking-mode")switchTracking(t.value);
  if(t.id==="sample-choice"){sample=t.value;synthetic();renderDecision();renderTraces();updateReadings();}
  if(t.id==="enrol-cue"){teaching=t.value;last=null;renderDecision();renderTraces();renderInput();}
  if(t.id==="feature"){feature=Number(t.value);renderTraces();byId("feature").focus();}
});
document.addEventListener("input",e=>{
  if(e.target.dataset.roi&&!capture)camera.roi[e.target.dataset.roi]=Number(e.target.value)/100;
  if(e.target.id==="sample-time"){samplePoint=Number(e.target.value);updateReadings();}
});
byId("camera-feed").addEventListener("click",e=>{
  if(mode!=="patch"||capture)return;const t=e.currentTarget,r=t.getBoundingClientRect(),scale=Math.min(r.width/t.width,r.height/t.height);
  camera.roi.x=SpeechMatch.clamp((e.clientX-r.left-(r.width-scale*t.width)/2)/(scale*t.width),0.2,0.8);
  camera.roi.y=SpeechMatch.clamp((e.clientY-r.top-(r.height-scale*t.height)/2)/(scale*t.height),0.2,0.85);
  for(const input of document.querySelectorAll("[data-roi]"))input.value=Math.round(camera.roi[input.dataset.roi]*100);
});
function route(){
  const name=location.hash.slice(1);
  if(!loanActive()&&["quick","quick-teach","quick-recognize"].includes(name)){
    if(mode!=="patch"){stopCamera();mode="patch";cachedModel=null;}
    source="live";quickMode=true;
    setView(name==="quick-teach"||!readyToRecognize()?"teach":"recognize",false);return;
  }
  if(quickMode && mode!==data.preferred){stopCamera();mode=data.preferred;cachedModel=null;}
  quickMode=false;
  if(name==="live"&&!loanActive()){source="live";setView("recognize",false);return;}
  if(loanActive()||["speak","book","studio","clinic","lab","compose","partner","review","type","edit","repair"].includes(name)){
    location.replace("communication.html"+(loanActive()?"#speak":location.hash));return;
  }
  if(!name && eligible().length)source="live";
  setView(name||"recognize",false);
}
window.addEventListener("popstate",route);
window.addEventListener("pagehide",()=>stopCamera());
document.addEventListener("visibilitychange",()=>{if(document.hidden&&(camera.active||opening||capture)){stopCamera();render();note("Camera stopped while this tab was hidden. Start it again to record.");}});
window.addEventListener("pageshow",e=>{if(e.persisted)location.reload();});
byId("art").innerHTML=mouthArt();byId("method").classList.add("card","method");route();

