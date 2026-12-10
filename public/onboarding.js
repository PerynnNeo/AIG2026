import {stepsForAccount, PARAGRAPH} from "./onboarding-plan.js";
import {createOnboardingCapture} from "./onboarding-capture.js";
import {bindCameraPicker} from "./camera-picker.js";
import {showSetupRoadmap} from "./onboarding-roadmap.js";
import {setupDestination} from "./onboarding-destination.js";
import {createPersonalPractice} from "./onboarding-personal.js";

const $=id=>document.getElementById(id);
const views=["welcome","auth","intro","practice","complete","personal"];
const params=new URLSearchParams(location.search);
const changeKey="rentak.account.changed.v1";
function destination(){
  return setupDestination(params.get("next"),account?.mode);
}

let account=null,view=null,login=false,busy=false;
let camera=null,preview="off",taking=false,pending=null,refreshCameras=null;
let trackingHint="";
let cameraVersion=0,takeVersion=0;
const currentStep=()=>stepsForAccount(account)[account?.completedSteps];
const personal=createPersonalPractice();

async function request(path,options={}){
  const {method="GET",body,owner}=options;
  const headers={};
  if(body!==undefined)headers["Content-Type"]="application/json";
  if(owner)headers["X-Rentak-Account"]=owner;
  let response;
  try{
    response=await fetch("/api/account/"+path,{method,headers,cache:"no-store",credentials:"same-origin",
      body:body===undefined?undefined:JSON.stringify(body)});
  }catch{throw Error("asecondvoice couldn’t reach the local server. Check that it is running and try again.");}
  const data=await response.json().catch(()=>null);
  if(!response.ok || !data){
    const error=Error(data?.error||"Account setup needs the asecondvoice local server. Reopen the app from its localhost address.");
    error.status=response.status;error.code=data?.code;
    throw error;
  }
  return data;
}
function announce(text,error=false){
  const message=$("network-message");
  message.textContent=text;message.hidden=!text;message.classList.toggle("error",error);
  $("reload").hidden=true;
}
function notifyTabs(){
  try{localStorage.setItem(changeKey,crypto.randomUUID());}catch{ /* Storage can be unavailable in private mode. */ }
}
function show(viewName,heading){
  if(viewName==="intro" || viewName==="practice"){
    $(viewName+"-camera-settings").append(document.querySelector("[data-laptop-camera]"));
    if(!refreshCameras)refreshCameras=bindCameraPicker($("camera-input"));
    else void refreshCameras();
  }
  if(viewName!=="practice"&&viewName!=="personal")personal.leave();
  const changing=view!==null;
  views.forEach(id=>{$(id).hidden=id!==viewName;});
  view=viewName;
  document.body.dataset.view=viewName;
  document.querySelector('meta[name="theme-color"]').content=viewName==="welcome"?"#091936":"#f8faff";
  $("identity").hidden=!account;$("signed-user").textContent=account?.username||"";
  if(heading&&changing)$(heading).focus();
}
function setLogin(value){
  login=value;
  $("auth-title").textContent=value?"Welcome back":"Create an account";
  $("auth-description").textContent=value?"Log in to continue your saved readings.":"Save your readings and return to them later.";
  $("auth-submit").textContent=value?"Log in":"Create account";
  $("change-mode").textContent=value?"New here? Sign up":"Already have an account? Log in";
  $("password").value="";$("password").autocomplete=value?"current-password":"new-password";
  $("password-help").hidden=value;$("auth-error").textContent="";
}
function updateBusy(value){
  busy=value;
  for(const id of ["entry-back","change-mode","guest","auth-submit","switch-login","switch-register","username","password","sign-out","pause","use-typing",
    "manage-calibrate","reset-readings","keep-readings","remove-readings","consent","teach-personal","manage-personal",
    "begin-personal","personal-label","personal-consent","personal-back","personal-change","personal-keep","personal-delete"])$(id).disabled=value;
  $("begin-readings").disabled=value||!$("consent").checked;
  if(view==="practice")updateControls();
  if(view==="intro")$("camera-input").disabled=value;
}
function showIntro(){
  const saved=account.completedSteps;
  $("intro-title").textContent=saved?"Resume practice":"Camera setup";
  $("intro-description").textContent=saved?`${saved} of ${stepsForAccount(account).length} readings saved. Resume when you’re ready.`:
    "Keep your mouth and chin in view.";
  $("begin-readings").textContent=saved?"Resume with camera":"Open camera";
  $("begin-readings").disabled=busy||!$("consent").checked;
  $("use-typing").textContent=account.mode==="typing"?"Continue using typing":"Use typing instead";
  show("intro","intro-title");
  showSetupRoadmap(account);
}
function showSummary(manage=false,afterSave=false){
  const saved=account.completedSteps, total=stepsForAccount(account).length;
  const guideToVoice=!manage && account.mode==="calibrated";
  $("complete-title").textContent=manage?"Your asecondvoice account":account.mode==="calibrated"?"Your reader is ready":"You’re ready to type";
  $("summary").textContent=account.mode==="calibrated"?
    "Your confirmed readings are saved. Live can compare how you mouth a phrase with your personal examples.":
    "Type your replies in Live. You can set up your camera later.";
  $("summary-user").textContent=account.username;
  $("summary-count").textContent=saved+" of "+total;
  $("manage-calibrate").hidden=saved>=total;
  $("manage-calibrate").textContent=account.mode==="calibrated"?"Add everyday words":saved?"Resume camera readings":"Set up camera readings";
  $("reset-tools").hidden=!manage||saved===0;
  toggleReset(false);
  const next=destination();
  const voiceSetup="/voice-setup.html?"+new URLSearchParams({next});
  const requestedVoice=params.get("next")==="/voice-setup.html";
  $("enter-app").href=requestedVoice?voiceSetup:next;
  $("enter-app").textContent=requestedVoice?"Continue to voice setup":next==="/live.html#type"?"Open typed replies":next==="/live.html"?"Open Live session":"Continue to asecondvoice";
  $("typing-voice-setup").href=voiceSetup;
  $("typing-voice-setup").hidden=manage||!afterSave||account.mode!=="typing"||requestedVoice;
  $("show-completion-roadmap").hidden=!guideToVoice;
  $("enter-app").classList.toggle("primary",!guideToVoice);
  $("enter-app").classList.toggle("outline",guideToVoice);
  show("complete","complete-title");
  if(guideToVoice)showSetupRoadmap(account,{next,afterSave});
}
function routeAccount(){
  globalThis.rentakAccount=account;
  if(!account){$("auth-form").reset();show("welcome","welcome-title");return;}
  if(account.completed && !(params.get("calibrate")==="1" && account.completedSteps<stepsForAccount(account).length)){
    showSummary(params.get("manage")==="1");return;
  }
  showIntro();
}

async function loadSession(){
  if(busy)return;
  updateBusy(true);announce("Opening your account…");
  try{
    const result=await request("session");
    account=result.account;$("consent").checked=false;announce("");routeAccount();
  }catch(error){announce(error.message,true);$("reload").hidden=false;}
  finally{updateBusy(false);}
}

// A second tab can sign in as someone else while this tab holds an unsaved take.
async function reconcile(error){
  if(![401,403,409].includes(error.status))return false;
  const prior=account?.id;
  const result=await request("session");
  stopPreview();account=result.account;
  $("consent").checked=false;routeAccount();
  announce(prior!==account?.id?"The signed-in account changed. Check the account before continuing.":
    "Your setup progress changed in another tab. Continue from the latest saved reading.");
  return true;
}
async function accountAction(operation){
  if(busy)return;
  updateBusy(true);announce("");
  try{await operation();}
  catch(error){
    try{if(await reconcile(error))return;}catch{ /* Retain the original action error for retry. */ }
    announce(error.message,true);
  }finally{updateBusy(false);}
}

function openForm(signIn){
  const switchingMode=view==="auth" && login!==signIn;
  announce("");setLogin(signIn);show("auth","auth-title");
  if(switchingMode)revealUpdatedContent($("auth-form"));
}

// Content can change in place while its screen (and the live preview) stays mounted.
function revealUpdatedContent(element){
  if(window.matchMedia("(prefers-reduced-motion: no-preference)").matches){
    element.animate([{opacity:0.3,transform:"translateY(5px)"},{opacity:1,transform:"translateY(0)"}],
      {duration:200,easing:"ease-out"});
  }
}
$("switch-login").onclick=()=>openForm(true);
$("change-mode").onclick=()=>openForm(!login);
$("entry-back").onclick=()=>{
  $("auth-form").reset();
  show("welcome",login?"switch-login":"switch-register");
};
const guestHelp=$("guest-help").textContent;
$("guest").onclick=async()=>{
  if(busy)return;
  updateBusy(true);announce("");
  $("guest-help").textContent="Opening guest setup…";
  try{
    try{
      account=(await request("guest",{method:"POST"})).account;
    }catch(error){
      // A previous click or another tab may already have established a session.
      if(error.code!=="account_conflict")throw error;
      account=(await request("session")).account;
      if(!account)throw error;
    }
    $("password").value="";$("consent").checked=false;
    $("guest-help").textContent=guestHelp;
    notifyTabs();routeAccount();
  }catch(error){
    $("guest-help").textContent=error.message+" Select Continue as guest to retry.";
  }finally{updateBusy(false);}
};
$("switch-register").onclick=()=>openForm(false);
$("auth-form").onsubmit=async event=>{
  event.preventDefault();
  if(busy)return;
  updateBusy(true);$("auth-error").textContent="";announce("");
  try{
    const result=await request(login?"login":"register",{method:"POST",body:{username:$("username").value.trim(),password:$("password").value}});
    account=result.account;$("password").value="";$("consent").checked=false;
    notifyTabs();routeAccount();
  }catch(error){$("auth-error").textContent=error.message;}
  finally{updateBusy(false);}
};
$("sign-out").onclick=()=>accountAction(async()=>{
  stopPreview();
  const owner=account.id;
  await request("logout",{method:"POST",owner});
  account=null;notifyTabs();$("consent").checked=false;login=true;routeAccount();
});
$("use-typing").onclick=()=>accountAction(async()=>{
  stopPreview();
  const result=await request("typing",{method:"POST",owner:account.id});
  account=result.account;notifyTabs();showSummary(false,true);
});
$("manage-calibrate").onclick=()=>{announce("");$("consent").checked=false;showIntro();};
function enterPersonal(){
  return accountAction(async()=>{
    const result=await request("personal-phrase",{owner:account.id});
    personal.leave();personal.setPhrase(result.phrase);show("personal","personal-title");
  });
}
$("teach-personal").onclick=enterPersonal;
$("manage-personal").onclick=enterPersonal;
$("roadmap-personal").onclick=enterPersonal;
$("personal-back").onclick=()=>{if(account.completed)showSummary(true);else showIntro();};
$("personal-change").onclick=()=>{$("personal-reset").hidden=false;$("personal-keep").focus();};
$("personal-keep").onclick=()=>{$("personal-reset").hidden=true;$("personal-change").focus();};
$("personal-delete").onclick=()=>accountAction(async()=>{
  await request("personal-phrase",{method:"DELETE",owner:account.id,body:{phraseId:personal.phrase.id}});
  personal.setPhrase(null);notifyTabs();
});
$("personal-form").onsubmit=async event=>{
  event.preventDefault();
  if(busy||!$("personal-consent").checked)return;
  await accountAction(async()=>{
    const result=await request("personal-phrase",{method:"POST",owner:account.id,body:{text:$("personal-label").value}});
    personal.setPhrase(result.phrase);personal.start();
    personal.describe();show("practice","practice-title");
  });
  if(view==="practice"&&personal.active)void openPreview();
};
$("personal-again").onclick=()=>{personal.retry();$("take-status").textContent="";updateControls();$("personal-intent").focus();};
$("personal-guided").onclick=()=>{stopPreview();$("consent").checked=false;if(currentStep())showIntro();else showSummary(true);};
$("personal-live").onclick=()=>accountAction(async()=>{
  stopPreview();
  if(!account.completed){
    const result=await request("typing",{method:"POST",owner:account.id});
    account=result.account;notifyTabs();
  }
  location.assign("/live.html#captions-title");
});
$("consent").onchange=()=>{$("begin-readings").disabled=busy||!$("consent").checked;};
$("reload").onclick=loadSession;
function toggleReset(confirm){
  $("reset-readings").hidden=confirm;$("reset-confirm").hidden=!confirm;
  if(confirm)$("keep-readings").focus();
}
$("reset-readings").onclick=()=>toggleReset(true);
$("keep-readings").onclick=()=>{toggleReset(false);$("reset-readings").focus();};
$("remove-readings").onclick=()=>accountAction(async()=>{
  const result=await request("calibration",{method:"DELETE",owner:account.id});
  account=result.account;notifyTabs();showSummary(true);announce("Your onboarding readings were removed.");
});

function describeStep(){
  const step=currentStep();
  if(!step)return;
  const paragraph=step.kind==="paragraph";
  const inRound=stepsForAccount(account).filter(s=>s.kind===step.kind && s.round===step.round && s.block===step.block);
  const position=inRound.findIndex(s=>s.id===step.id);
  $("practice-title").textContent=paragraph?"Practise a sentence":"Reading practice";
  $("round-label").textContent=step.block==="final" ? `Final practice · ${position+1} of ${inRound.length}` :
    `Round ${step.round} of 2 · ${paragraph?"Sentence":"Reading"} ${position+1} of ${inRound.length}`;
  $("round-dots").replaceChildren(...inRound.map((_,index)=>{
    const dot=document.createElement("span");
    if(index===position)dot.className="current";
    return dot;
  }));
  $("short-prompt-label").textContent=step.text.includes(" ")?"Silently mouth this phrase":"Silently mouth this word";
  $("reading-count").textContent=`${account.completedSteps} of ${stepsForAccount(account).length}`;
  $("reading-progress").value=account.completedSteps;
  $("reading-progress").max=stepsForAccount(account).length;
  $("paragraph-prompt").hidden=!paragraph;
  $("reading-text").textContent=step.text;
  if(paragraph){
    const target=$("paragraph");target.replaceChildren();
    PARAGRAPH.forEach((text,i)=>{
      if(i)target.append(" ");
      const sentence=document.createElement("span");
      sentence.textContent=text;
      if(i===position)sentence.setAttribute("aria-current","step");
      target.append(sentence);
    });
    target.setAttribute("aria-label","Mouth this sentence. "+step.text+" Full paragraph. "+PARAGRAPH.join(" "));
  }
}
function showTrackingHint(){
  const hint=preview==="ready"&&!pending?trackingHint:"";
  if($("tracking-message").textContent!==hint)$("tracking-message").textContent=hint;
}
function updateControls(){
  const ready=preview==="ready", opening=preview==="opening";
  $("camera-state").textContent=taking?"Capturing":ready?"On":opening?"Opening":"Off";
  $("camera-empty").hidden=ready||(opening&&$("camera").readyState>=2&&!!$("camera").srcObject);
  $("camera-input").disabled=busy||taking||opening||!!pending;
  $("open-camera").hidden=ready||opening||!!pending;$("open-camera").disabled=busy;
  $("record").hidden=taking||!!pending||preview==="off"||personal.hasResult;$("record").disabled=busy||!ready;
  let instruction="Centre your face in the circle.";
  if(ready){
    instruction=personal.testing?"Choose what to mouth, then start a take.":"Mouth this at your usual pace.";
    if(personal.testing&&taking)instruction="Mouth your choice at your usual pace.";
    if(personal.hasResult)instruction="Your test result";
  }
  $("practice-instruction").textContent=instruction;
  $("finish-take").hidden=!taking;$("cancel-take").hidden=!taking;
  $("save").hidden=!pending;$("save").disabled=busy;
  $("retry").hidden=!pending;$("retry").disabled=busy;
  $("personal-again").hidden=!personal.hasResult;
  $("personal-again").disabled=busy;
  $("personal-intent").disabled=busy||taking||personal.hasResult;
  $("personal-guided").disabled=busy;
  $("personal-live").disabled=busy||taking;
  showTrackingHint();
}
function stopPreview(keepTake=false){
  cameraVersion++;takeVersion++;taking=false;preview="off";
  if(!keepTake)pending=null;
  const old=camera;camera=null;old?.close();
  trackingHint="";
  $("camera-message").textContent="";
  $("take-status").textContent=pending?"Your take is ready to save.":"";
  updateControls();
}
async function openPreview(){
  const consent=personal.active?$("personal-consent"):$("consent");
  if(view!=="practice"||preview==="opening"||taking||busy||!consent.checked)return;
  stopPreview();
  const version=cameraVersion;
  preview="opening";updateControls();$("camera-message").textContent="Opening the camera…";
  try{
    camera=createOnboardingCapture({video:$("camera"),
      onStatus:text=>{if(version===cameraVersion)$("camera-message").textContent=text;},
      onTracking:message=>{
        if(version!==cameraVersion)return;
        trackingHint=message;showTrackingHint();
      },
      onDisconnect:()=>{
        if(version!==cameraVersion)return;
        stopPreview(true);$("camera-message").textContent="The camera disconnected. Reconnect it and open the camera again.";
      }});
    await camera.open({deviceId:$("camera-input").value});
    if(version!==cameraVersion)return;
    preview="ready";void refreshCameras();
    $("camera-message").textContent="";
    $("take-status").textContent="";
  }catch(error){
    if(version!==cameraVersion)return;
    stopPreview();$("camera-message").textContent=error.message||"The camera could not open. Choose an available camera and try again.";
  }
  updateControls();
}
function beginPractice(){
  if(busy||!account||!$("consent").checked||!currentStep())return;
  announce("");describeStep();show("practice","practice-title");void openPreview();
}
$("begin-readings").onclick=beginPractice;
$("camera").addEventListener("playing",()=>{
  if(preview==="opening"&&$("camera").srcObject)$("camera-empty").hidden=true;
});
$("open-camera").onclick=openPreview;
$("camera-input").onchange=()=>{if(preview==="ready")void openPreview();};
$("pause").onclick=()=>{
  stopPreview();
  if(personal.active){void enterPersonal();return;}
  showIntro();announce("Setup paused. Your confirmed readings are saved.");
};
$("record").onclick=async()=>{
  if(!camera||preview!=="ready"||taking||pending||busy)return;
  const version=++takeVersion,step=currentStep(),intent=$("personal-intent").value;
  taking=true;updateControls();$("finish-take").focus();
  $("take-status").textContent=personal.testing?"Select Done when you finish. Up to 12 seconds.":
    "Mouth the prompt, then select Done. Up to 12 seconds.";
  try{
    const result=await camera.capture();
    if(version!==takeVersion)return;
    taking=false;
    $("camera-message").textContent="";
    if(personal.testing){
      personal.score(result.signature,intent);updateControls();
      $("take-status").textContent="Test complete. No example was saved.";
      $("personal-again").focus();return;
    }
    pending=personal.active?{phraseId:personal.phrase.id,take:personal.phrase.nextTake,signature:result.signature}:
      {stepId:step.id,signature:result.signature};
    updateControls();
    $("take-status").textContent="Save this example if you mouthed the prompt, or try again.";
    $("save").focus();
  }catch(error){
    if(version!==takeVersion)return;
    taking=false;updateControls();
    $("camera-message").textContent="";
    $("take-status").textContent=error.name==="MouthNotDetectedError"
      ?"No mouth detected. Centre your face in the circle and try again."
      :error.message||"This take could not be read. Try another take.";
    $("record").focus();
  }
};
$("finish-take").onclick=()=>{if(taking)camera?.finish();};
// Successive actions share a position. Consume the second click of a double-click
// before it can activate the control that just replaced the first one.
document.querySelector(".take-actions .controls").addEventListener("click",event=>{
  if(event.detail>1)event.stopPropagation();
},true);
$("cancel-take").onclick=()=>{
  takeVersion++;taking=false;camera?.cancel();updateControls();
  $("take-status").textContent="Take cancelled. You can start a new take.";$("record").focus();
};
$("retry").onclick=()=>{
  pending=null;updateControls();
  $("take-status").textContent=preview==="ready"?"Start a new take whenever you’re ready.":"Open the camera for a new take.";
  $(preview==="ready"?"record":"open-camera").focus();
};
let chimeContext;
function prepareChime(){
  if(!$("sound").checked || !window.AudioContext)return;
  try{
    chimeContext??=new AudioContext();
    if(chimeContext.state==="suspended")void chimeContext.resume().catch(()=>{});
  }catch{ /* Visual feedback is always available. */ }
}
function playChime(){
  if(!$("sound").checked || chimeContext?.state!=="running")return;
  const start=chimeContext.currentTime;
  [622,830].forEach((frequency,index)=>{
    const note=chimeContext.createOscillator();
    const gain=chimeContext.createGain();
    const at=start+index*0.095;
    note.frequency.value=frequency;
    gain.gain.setValueAtTime(0.0001,at);
    gain.gain.exponentialRampToValueAtTime(0.055,at+0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001,at+0.18);
    note.connect(gain).connect(chimeContext.destination);
    note.onended=()=>{note.disconnect();gain.disconnect();};
    note.start(at);note.stop(at+0.19);
  });
}
$("save").onclick=()=>accountAction(async()=>{
  if(!pending||(!personal.active&&pending.stepId!==currentStep()?.id))return;
  prepareChime();
  const saved=await request(personal.active?"personal-take":"calibration",{
    method:"POST",owner:account.id,body:{...pending,confirmed:true}
  });
  const updated=saved.account;
  account=updated;pending=null;
  if(personal.active){
    personal.setPhrase(saved.phrase);
    if(saved.phrase.nextTake===null)notifyTabs();
    $("reading-count").textContent=`${saved.phrase.samples.length} of 2`;
    $("reading-progress").value=saved.phrase.samples.length;
  }else{
    $("reading-count").textContent=`${updated.completedSteps} of ${stepsForAccount(account).length}`;
    $("reading-progress").value=updated.completedSteps;
  }
  $("save").disabled=true;
  $("saved-check").hidden=false;
  $("take-status").textContent="";
  $("saved-label").textContent="Reading saved";
  playChime();
  await new Promise(resolve=>setTimeout(resolve,850));
  $("saved-check").hidden=true;
  $("saved-label").textContent="";
  if(personal.active){personal.describe();}
  else if(!currentStep()){
    stopPreview();notifyTabs();showSummary(false,true);return;
  }else{describeStep();}
  revealUpdatedContent($("phrase-prompt"));
  updateControls();
  $("take-status").textContent=preview==="ready"?"":"Open the camera for the next prompt.";
  $("reading-text").focus({preventScroll:true});
});

window.addEventListener("storage",event=>{
  if(event.key===changeKey||event.key===null){stopPreview();location.reload();}
});
window.addEventListener("pagehide",()=>stopPreview());
window.addEventListener("pageshow",event=>{if(event.persisted){location.reload();}});
document.addEventListener("visibilitychange",()=>{
  if(document.hidden && view==="practice" && preview!=="off"){
    stopPreview(true);$("camera-message").textContent="Camera paused while this tab was hidden. Open it when you’re ready.";
  }
});
void loadSession();
