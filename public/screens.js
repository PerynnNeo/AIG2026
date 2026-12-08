"use strict";
const byId=id=>document.getElementById(id);
const escText=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[c]));
const fixed=(v,d=2)=>Number.isFinite(v)?v.toFixed(d):"—";
const pct=v=>Number.isFinite(v)?Math.round(100*v)+"%":"—";
const labButton=(id,label,style="btn",disabled=false)=>`<button id="${id}" type="button" class="${style}"${disabled?" disabled":""}>${escText(label)}</button>`;
const field=(id,title,options,value)=>`<label class="field">${title}<select id="${id}">${options.map(([k,v])=>`<option value="${escText(k)}"${k===value?" selected":""}>${escText(v)}</option>`).join("")}</select></label>`;
const stat=(label,value,note="")=>`<div class="metric"><small>${escText(label)}</small><strong>${escText(value)}</strong><span>${escText(note)}</span></div>`;
function mouthArt(){
  const pts=[[45,75],[68,60],[87,48],[101,54],[114,50],[128,54],[141,48],[159,60],[183,75],[163,87],[140,96],[114,99],[89,96],[66,88]];
  return `<svg viewBox="0 0 230 145" role="img" aria-label="Schematic lip outline"><path d="M20 47v-13h18m155 0h18v13m0 51v13h-18m-155 0H20V98" fill="none" stroke="#86ab97" stroke-width="1.5"/><polygon points="${pts.map(p=>p.join(",")).join(" ")}" stroke="#daef9d" fill="#345749" stroke-width="1.7"/><path d="M45 75 Q75 64 100 69 Q114 74 128 69 Q156 63 183 75 Q146 85 114 83 Q77 84 45 75" fill="#1c332e" stroke="#99bf9b" stroke-width="1.3"/>${pts.map(([x,y])=>`<circle cx="${x}" cy="${y}" r="2.3" fill="#e7f3a9"/>`).join("")}</svg>`;
}
function chart(observed,reference){
  if(observed.length<2)return '<p class="helper">Capture a take to see its movement trace.</p>';
  const w=700,h=164,l=54,r=16,t=12,b=30,all=observed.concat(reference||[]),lo=Math.min(-0.04,...all),hi=Math.max(0.08,...all),span=hi-lo;
  const x=(i,n)=>l+(w-r-l)*i/Math.max(1,n-1),y=v=>t+(h-b-t)*(1-(v-lo)/span);
  const path=a=>a.map((v,i)=>(i?"L":"M")+x(i,a.length).toFixed(1)+","+y(v).toFixed(1)).join(" ");
  const ticks=[lo,lo+span/2,hi].map(v=>`<line class="grid" x1="${l}" x2="${w-r}" y1="${y(v)}" y2="${y(v)}"/><text x="${l-8}" y="${y(v)+4}" text-anchor="end">${v.toFixed(2)}</text>`).join("");
  return `<svg class="chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="Observed movement and the aligned nearest reference on a relative time axis">${ticks}<path d="${path(observed)}" stroke="#007c68" stroke-width="3" fill="none" stroke-linejoin="round"/>${reference?`<path d="${path(reference)}" stroke="#a05a36" stroke-width="2.5" stroke-dasharray="6 5" fill="none"/>`:""}<text x="${l}" y="${h-5}">Start</text><text x="${w-r}" y="${h-5}" text-anchor="end">End of movement</text></svg>`;
}
function updateReadings(){
  const example=source==="example",minfo=SpeechMatch.modes[example?"mesh":mode],raw=example?last?.frames?.[samplePoint]?.v:sensorReading;
  byId("feature-readings").innerHTML=minfo.names.map((n,i)=>`<div><span>${escText(n)}</span><strong>${raw?fixed(raw[i],3):"—"}</strong><small>${escText(minfo.units[i])}</small></div>`).join("");
  if(example){
    const sec=(last?.frames?.[samplePoint]?.t||0)/1000;
    const el=document.getElementById("sample-clock");if(el)el.textContent=fixed(sec,2)+" s";
    const svg=byId("art").querySelector("svg");
    if(svg&&raw){
      const sx=SpeechMatch.clamp(raw[1]/0.46,0.72,1.32),sy=SpeechMatch.clamp(0.60+raw[0]*8,0.55,1.72);
      svg.style.transform="scale("+sx+","+sy+")";
    }
  }else{const svg=byId("art").querySelector("svg");if(svg)svg.style.transform="";}
}

function renderHeader(){
  const meta={
    recognize:["Personal silent cues","Word recognizer","See which word your mouth movement matches and how the decision was made."],
    teach:["Personal vocabulary","Teach your cues","Record three silent examples per word. Start with two or three cues that move your mouth differently."],
    test:["Evaluation","Blind test","Try new takes against frozen reference recordings. The prompt is used only when scoring the result."],
    method:["Engineering notes","How it works","What the camera measures, what the research supports, and what to build next."]
  }[view];
  if(quickMode){
    meta[1]=view==="teach"?"Teach a quick word cue":"Quick word cues";
    meta[2]=view==="teach"?"Add your greeting or choose a saved cue. Record three separate takes with the guided mouth crop.":"Capture one enrolled word and review the message before sharing it.";
  }
  ["context","title","intro"].forEach((id,i)=>byId(id).textContent=meta[i]);
  document.querySelectorAll("[data-view]").forEach(b=>{if(b.dataset.view===view)b.setAttribute("aria-current","page");else b.removeAttribute("aria-current");});
  byId("example-mode").setAttribute("aria-pressed",String(source==="example"));byId("live-mode").setAttribute("aria-pressed",String(source==="live"));
  document.querySelector(".source-switch").hidden=view!=="recognize"||quickMode;
  byId("add-cue-panel").hidden=view!=="teach";
  for(const control of byId("add-cue-form").elements)control.disabled=Boolean(capture||opening);
  byId("workbench").hidden=view==="method";byId("method").hidden=view!=="method";byId("tests").hidden=view!=="test";
}
function renderInput(){
  const ex=source==="example";byId("sensor-label").textContent=ex?"Synthetic example":camera.active?"Camera on":"Camera off";byId("sensor-label").classList.toggle("live",camera.active);
  byId("cue-camera-field").hidden=ex;
  byId("cue-camera").disabled=Boolean(capture);
  byId("input-title").textContent=view==="teach"?"Enrollment camera":view==="test"?"Test camera":"Input signal";
  byId("art").hidden=camera.active;byId("camera-feed").hidden=!camera.active;byId("feed").classList.toggle("live-feed",camera.active);
  byId("input-src").textContent=ex?"ILLUSTRATED INPUT":modeName().toUpperCase();
  byId("feed-status").textContent=ex?"Example traces · no camera recording":camera.active?(cameraHint||"Position your mouth, then capture."):"Camera off";
  let out="";
  if(ex){
    out=field("sample-choice","Inspect an example",[["kopi","Kopi"],["repeat","Repeat"],["wait","Wait"],["ambiguous","Two similar cues"],["still","No movement"],["unknown","Unfamiliar movement"]],sample)+
    `<div class="buttons">${labButton("use-own","Use my camera","btn primary")}<span class="helper">The same matcher scores these generated traces.</span></div>`;
  }else{
    const tracker=quickMode?"":field("tracking-mode","Tracking method",[["mesh","Face landmarks"],["patch","Guided mouth crop · offline"]],mode);
    out=`<div class="line-controls">${tracker}${labButton("power",camera.active?"Stop camera":opening?"Cancel camera startup":"Start camera",camera.active||opening?"btn":"btn primary")}</div>`;
    if(mode==="patch")out+=`<p class="helper">Centre your lips inside the box. Tap the preview to reposition it. Keep your head still. This mode measures dark pixels inside the box.</p><details id="crop-adjust"><summary>Adjust mouth box</summary>${[["x","Horizontal centre",20,80],["y","Vertical centre",20,85],["width","Box width",15,55]].map(([k,v,min,max])=>`<label class="field">${v}<input type="range" data-roi="${k}" min="${min}" max="${max}" value="${Math.round(camera.roi[k]*100)}"></label>`).join("")}</details>`;
    else out+='<p class="helper">Face the camera with your mouth uncovered. The tracker downloads once per browser cache. Only start a take when you are ready.</p>';
    if(view==="teach"){
      out+=field("enrol-cue","Word to teach",words.map(p=>[p.id,p.cue]),teaching);
      out+=`<div class="buttons">${labButton("record","Record a training take","btn primary",!camera.active||!!capture||!words.length||takesFor(teaching).length>=12)}<a class="btn" href="communication.html#book">Edit vocabulary</a></div>`;
    }else if(view==="test"){
      if(testSession&&!testDone()){
        out+=`<p><b>Private prompt ${testSession.rows.length+1} of ${testSession.deck.length}</b><br>${escText(promptText(testSession.deck[testSession.rows.length]))}</p><div class="buttons">${labButton("record","Record test take","btn primary",!camera.active||!!capture)}</div>`;
      }else out+=`<div class="buttons">${labButton("begin-test",testDone()?"Start another blind test":"Start a blind test","btn primary",eligible().length<2||!!capture)}</div>`;
    }else{
      out+=`<div class="buttons">${labButton("record","Capture a silent word","btn primary",!camera.active||!readyToRecognize()||!!capture)}${labButton("teach-short","Teach my cues","btn")}</div>`;
    }
    if(quickMode)out+='<p class="helper"><a href="index.html#live">Open full cue controls</a></p>';
    const count=eligible().length;
    if(view!=="test"||!testSession)out+=`<p class="helper">${count} eligible ${count===1?"cue":"cues"} for ${escText(modeName().toLowerCase())}. ${quickMode?(count?"Hold still, mouth once, then relax to finish.":"Three usable takes of one cue unlock a reviewable suggestion."):(count<2?"Recognition unlocks after two words have three takes each.":"Start still, then mouth one cue when prompted.")}</p>`;
    out+='<details><summary>Camera and storage</summary><p class="helper">Video frames are processed in this tab. Only numerical training traces and test scores are saved on this browser. The face tracker fetches its software and weights from jsDelivr and Google. Guided mouth crop uses only the files in this app.</p></details>';
  }
  if(ex)out+='<label class="scrubber">Inspect a frame <input type="range" id="sample-time" min="0" max="'+(last.frames.length-1)+'" value="'+samplePoint+'"> <output id="sample-clock"></output></label>';
  byId("input-controls").innerHTML=out;
  updateReadings();
  if(capture||opening)document.querySelectorAll("#input-controls select,#input-controls input").forEach(el=>el.disabled=true);
}
function tableRanks(ranks){
  const mx=Math.max(0.01,...ranks.map(r=>r.d));
  return `<table class="rank-table"><thead><tr><th scope="col">Candidate</th><th scope="col">DTW distance</th><th scope="col">Accept below or at</th></tr></thead><tbody>${ranks.slice(0,4).map(r=>`<tr><td>${escText(cueName(r.id))}</td><td class="num">${fixed(r.d,3)} <span class="bar" style="width:${Math.round(65*r.d/mx)}px"></span></td><td class="num">${fixed(r.limit,3)}</td></tr>`).join("")}</tbody></table>`;
}
function renderDecision(){
  const box=byId("decision");
  if(view==="teach"){
    const p=words.find(w=>w.id===teaching);
    box.innerHTML=`<div class="cardhead"><h2>Your training set</h2><span class="label">${escText(modeName())}</span></div><p class="helper">A training take records how you mouth the cue. The longer message is your saved wording.</p><ul class="enroll-list">${words.map(w=>`<li><strong>${escText(w.cue)}</strong><span class="tally">${takesFor(w.id).length} / 3 minimum</span></li>`).join("")}</ul>${p?`<p class="helper"><b>${escText(p.cue)}</b> shares “${escText(p.message)}” after confirmation.</p>`:""}<div class="buttons">${labButton("try-live","Try recognition","btn tint",!readyToRecognize())}${labButton("clear-open","Clear device data","btn")}</div>`;
    return;
  }
  if(!last){
    const phase=view==="test"?"Test decision":"Word decision";
    box.innerHTML=`<div class="cardhead"><h2>${phase}</h2></div><h3>${readyToRecognize()?"Ready for a take":quickMode?"Teach a word":"Teach two words"}</h3><p class="reason">${readyToRecognize()?"The distances and decision will appear after you capture a new silent movement.":quickMode?"Save three usable recordings of a cue to try it.":"Save three usable takes for each of two words using the same tracking method."}</p>${labButton("teach-empty","Open cue training","btn")}`;
    return;
  }
  const {result:r,prep}=last,top=r.ranks[0],names={candidate:"Possible cue",match:"Matched",ambiguous:"Two close cues",unknown:"No match",retry:"Retake",untrained:"Enrollment needed"};
  const title=(r.state==="match"||r.state==="candidate")?cueName(top.id):r.state==="ambiguous"?"Choose the intended word":r.state==="retry"?"Try again":r.state==="unknown"?"Unfamiliar movement":"Teach more cues";
  const real=source==="live"&&view==="recognize", options=(r.state==="match"||r.state==="candidate")?r.ranks.slice(0,1):r.state==="ambiguous"?r.ranks.slice(0,2):[];
  box.innerHTML=`<div class="result-head"><span class="over">${view==="test"?"Blind-test decision":"Word decision"}</span><span class="pill ${r.state}">${names[r.state]}</span></div><h3>${escText(title)}</h3><p class="reason">${escText(r.reason)}</p>${top?`<div class="measure-grid">${stat("Closest distance",fixed(top.d,3),"lower is closer")}${r.ranks.length>1?stat("Lead over #2",pct(r.gap),"18% minimum lead"):""}${stat("Distance limit",fixed(top.limit,3),"learned for this cue")}</div>${tableRanks(r.ranks)}`:`<p class="helper">${prep.stats.valid} of ${prep.stats.total} frames usable · ${fixed(prep.stats.fps,1)} frames/s</p>`}${real&&options.length===1?`<p class="helper">Saved message: “${escText(words.find(w=>w.id===options[0].id)?.message)}”</p>`:""}${real?`<div class="buttons">${options.map(w=>`<button class="btn tint" data-share="${escText(w.id)}">Review “${escText(cueName(w.id))}”</button>`).join("")}<a href="communication.html#speak">Choose or type a message</a></div>`:""}${source==="example"?"<p class='helper'>Illustrative input. Scores are calculated from the example traces.</p>":""}`;
}
function plotData(){
  if(!last)return {line:[],ref:null};
  const {prep,frames,result}=last;
  if(prep.ok)return{line:prep.trace.seq.map(v=>v[feature]),ref:result.alignment?.ref.map(v=>v[feature])||null};
  const good=frames.filter(f=>f.v),start=good[0]?.t??0,base=good.filter(f=>f.t-start<=270).map(f=>f.v[feature]);
  if(!base.length)return {line:[],ref:null};
  return {line:good.map(f=>(f.v[feature]-SpeechMatch.median(base))/SpeechMatch.modes[last.mode].scales[feature]),ref:null};
}
function renderTraces(){
  const info=SpeechMatch.modes[last?.mode||mode],{line,ref}=plotData(),s=last?.prep.stats;
  const read=(name,value)=>`<div><dt>${name}</dt><dd>${escText(value)}</dd></div>`;
  byId("traces").innerHTML=`<div class="cardhead"><h2>Movement over time</h2><label class="field">Feature<select class="select-small" id="feature">${info.names.map((v,i)=>`<option value="${i}"${i===feature?" selected":""}>${escText(v)}</option>`).join("")}</select></label></div><div class="signal-layout"><div>${chart(line,ref)}<div class="legend"><span>${source==="example"?"Example take":"Measured take"}</span>${ref?"<span>Closest reference, time-aligned</span>":""}</div><p class="helper">Vertical axis shows change from rest in scaled feature units. Time runs left to right.</p></div><dl class="readouts">${read("Usable frames",s?`${s.valid} / ${s.total}`:"—")}${read("Capture rate",s?`${fixed(s.fps,1)} fps`:"—")}${read("Active movement",s?`${fixed(s.activeMs/1000,2)} s`:"—")}${read("Decision time",last?`${fixed(last.latency,1)} ms`:"—")}</dl></div>${last?.result.alignment?`<details><summary>Compare all four features</summary><table class="rank-table"><thead><tr><th>Feature</th><th>Mean absolute mismatch vs nearest take</th></tr></thead><tbody>${info.names.map((n,i)=>`<tr><td>${escText(n)}</td><td>${fixed(last.result.alignment.errors[i],3)} scaled units</td></tr>`).join("")}</tbody></table><p class="helper">The class score averages its two closest takes. The dashed trace and feature errors describe its single closest take.</p></details>`:""}<details><summary>How the decision is calculated</summary><p class="helper">Each take starts with 270 ms at rest. The system subtracts this baseline, trims idle ends, and resamples the movement to 32 points. Four scaled features enter dynamic time warping (DTW). It aligns movements made at different speeds and adds a small duration penalty. Each word is scored by averaging its two nearest takes.</p><p class="helper">The acceptance distance is twice the median within-word leave-one-out distance plus 0.10, bounded to 0.18–0.80. The best candidate must also lead the runner-up by at least 18% of the runner-up’s distance. These are initial engineering settings. Quality gates include at least 80% usable frames and 8 frames/s. Decision time covers preprocessing and matching after capture.</p><p class="helper">Landmark mode measures inner-lip opening, corner-to-corner width, outer-lip height divided by width, and nose-to-chin displacement. Distances are normalized to eye span after correcting head roll. Guided crop uses the height, width, area and vertical centre of the dark region inside the mouth box. The two methods have separate reference banks.</p></details>`;
}

