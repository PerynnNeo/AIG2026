import {ONBOARDING_STEPS, PARAGRAPH} from "./onboarding-plan.js";
import {createOnboardingCapture} from "./onboarding-capture.js";
import {bindCameraPicker} from "./camera-picker.js";

const $=id=>document.getElementById(id);
const views=["auth","intro","practice","complete"];
const params=new URLSearchParams(location.search);
const changeKey="rentak.account.changed.v1";
const appPages=new Set(["/","/index.html","/live.html","/sentence.html","/communication.html","/wearable.html","/handover.html","/audience.html"]);
function destination(){
  const home=account?.mode==="typing"?"/live.html#type":"/live.html";
  const next=params.get("next");
  if(next){
    try{
      const url=new URL(next,location.origin);
      if(url.origin===location.origin && !url.username && !url.password && appPages.has(url.pathname)){
        if(["/","/index.html","/live.html"].includes(url.pathname) && !url.hash && !url.search)return home;
        return url.pathname+url.search+url.hash;
      }
    }catch{ /* Open Live if the original link is unavailable. */ }
  }
  return home;
}

let account=null,view=null,login=false,busy=false;
let camera=null,preview="off",taking=false,pending=null,refreshCameras=null;
let cameraVersion=0,takeVersion=0;
const currentStep=()=>ONBOARDING_STEPS[account?.completedSteps];

async function request(path,options={}){
  const {method="GET",body,owner}=options;
  const headers={};
  if(body!==undefined)headers["Content-Type"]="application/json";
  if(owner)headers["X-Rentak-Account"]=owner;
  let response;
  try{
    response=await fetch("/api/account/"+path,{method,headers,cache:"no-store",credentials:"same-origin",
      body:body===undefined?undefined:JSON.stringify(body)});
  }catch{throw Error("Rentak couldn’t reach the local server. Check that it is running and try again.");}
  const data=await response.json().catch(()=>null);
  if(!response.ok || !data){
    const error=Error(data?.error||"Account setup needs the Rentak local server. Reopen the app from its localhost address.");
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
  const changing=view!==null;
  views.forEach(id=>{$(id).hidden=id!==viewName;});
  view=viewName;
  $("identity").hidden=!account;$("signed-user").textContent=account?.username||"";
  if(heading&&changing)$(heading).focus({preventScroll:true});
}
function setLogin(value){
  login=value;
  $("welcome-title").textContent=value?"Welcome back":"Set up Rentak";
  $("welcome-description").textContent=value?"Sign in to open your app or continue your saved readings on this computer.":
    "Give the reader a few examples of how you mouth words. Your account keeps your progress on this computer.";
  $("auth").querySelector(".roadmap").hidden=value;
  $("auth").querySelector(".setup-note").hidden=value;
  $("switch-login").setAttribute("aria-pressed",String(value));
  $("switch-register").setAttribute("aria-pressed",String(!value));
  $("auth-title").textContent=value?"Sign in":"Create an account";
  $("auth-submit").textContent=value?"Sign in":"Create account";
  $("password").value="";$("password").autocomplete=value?"current-password":"new-password";
  $("password-help").hidden=value;$("auth-error").textContent="";
}
function updateBusy(value){
  busy=value;
  for(const id of ["auth-submit","switch-login","switch-register","username","password","sign-out","pause","use-typing",
    "manage-calibrate","reset-readings","keep-readings","remove-readings","consent"])$(id).disabled=value;
  $("begin-readings").disabled=value||!$("consent").checked;
  if(view==="practice")updateControls();
  if(view==="intro")$("camera-input").disabled=value;
}
function showIntro(){
  const saved=account.completedSteps;
  $("intro-title").textContent=saved?"Continue your readings":"Calibrate your reader";
  $("intro-description").textContent=saved?`${saved} of ${ONBOARDING_STEPS.length} readings saved. Resume at the next prompt when you’re ready.`:
    "Mouth the words on screen at your usual pace. You can retry each take before saving it.";
  $("begin-readings").textContent=saved?"Resume with camera":"Open camera and begin";
  $("begin-readings").disabled=busy||!$("consent").checked;
  $("use-typing").textContent=account.mode==="typing"?"Continue using typing":"Use typing instead";
  show("intro","intro-title");
}
function showSummary(manage=false){
  const saved=account.completedSteps, total=ONBOARDING_STEPS.length;
  $("complete-title").textContent=manage?"Your Rentak account":account.mode==="calibrated"?"Your reader is ready":"You’re ready to type";
  $("summary").textContent=account.mode==="calibrated"?
    "Your confirmed readings are saved. Live can compare how you mouth a phrase with your personal examples.":
    "You can type replies in Live and return here for camera setup whenever you like.";
  $("summary-user").textContent=account.username;
  $("summary-count").textContent=saved+" of "+total+" steps completed";
  $("manage-calibrate").hidden=saved>=total;
  $("manage-calibrate").textContent=saved?"Resume camera readings":"Set up camera readings";
  $("reset-tools").hidden=!manage||saved===0;
  toggleReset(false);
  $("enter-app").href=destination();
  const next=destination();
  $("enter-app").textContent=next==="/live.html#type"?"Open typed replies":next==="/live.html"?"Open Live session":"Continue to Rentak";
  show("complete","complete-title");
}
function routeAccount(){
  globalThis.rentakAccount=account;
  if(!account){$("auth-form").reset();setLogin(login);show("auth","welcome-title");return;}
  if(account.completed && !(params.get("calibrate")==="1" && account.completedSteps<ONBOARDING_STEPS.length)){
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

$("switch-login").onclick=()=>setLogin(true);
$("switch-register").onclick=()=>setLogin(false);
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
  account=result.account;notifyTabs();showSummary();
});
$("manage-calibrate").onclick=()=>{announce("");$("consent").checked=false;showIntro();};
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
  const inRound=ONBOARDING_STEPS.filter(s=>s.kind===step.kind && s.round===step.round);
  const position=inRound.findIndex(s=>s.id===step.id);
  $("practice-title").textContent=paragraph?"Read a paragraph":"Words and phrases";
  $("round-label").textContent=`Round ${step.round} of 2 · ${paragraph?"Sentence":"Reading"} ${position+1} of ${inRound.length}`;
  $("short-prompt-label").textContent=step.text.includes(" ")?"Silently mouth this phrase":"Silently mouth this word";
  $("reading-count").textContent=`${account.completedSteps} of ${ONBOARDING_STEPS.length}`;
  $("reading-progress").value=account.completedSteps;
  $("reading-progress").max=ONBOARDING_STEPS.length;
  $("phrase-prompt").hidden=paragraph;$("paragraph-prompt").hidden=!paragraph;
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
function updateControls(){
  const ready=preview==="ready", opening=preview==="opening";
  $("camera-state").textContent=taking?"Capturing":ready?"On":opening?"Opening":"Off";
  $("camera-empty").hidden=ready;
  $("camera-input").disabled=busy||taking||opening||!!pending;
  $("open-camera").hidden=ready||opening||!!pending;$("open-camera").disabled=busy;
  $("record").hidden=taking||!!pending;$("record").disabled=busy||!ready;
  $("finish-take").hidden=!taking;$("cancel-take").hidden=!taking;
  $("save").hidden=!pending;$("save").disabled=busy;
  $("retry").hidden=!pending;$("retry").disabled=busy;
}
function stopPreview(keepTake=false){
  cameraVersion++;takeVersion++;taking=false;preview="off";
  if(!keepTake)pending=null;
  const old=camera;camera=null;old?.close();
  $("camera-message").textContent="";
  $("take-status").textContent=pending?"Your take is ready to save or retry.":"Open the camera to start a take.";
  updateControls();
}
async function openPreview(){
  if(view!=="practice"||preview==="opening"||taking||busy||!$("consent").checked)return;
  stopPreview();
  const version=cameraVersion;
  preview="opening";updateControls();$("camera-message").textContent="Opening the camera…";
  try{
    camera=createOnboardingCapture({video:$("camera"),
      onStatus:text=>{if(version===cameraVersion)$("camera-message").textContent=text;},
      onDisconnect:()=>{
        if(version!==cameraVersion)return;
        stopPreview(true);$("camera-message").textContent="The camera disconnected. Reconnect it and open the camera again.";
      }});
    await camera.open({deviceId:$("camera-input").value});
    if(version!==cameraVersion)return;
    preview="ready";void refreshCameras();
    $("camera-message").textContent="Keep your face in view and in steady light.";
    $("take-status").textContent="Select Start take, mouth the words, then select Finish take.";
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
$("open-camera").onclick=openPreview;
$("camera-input").onchange=()=>{if(preview==="ready")void openPreview();};
$("pause").onclick=()=>{stopPreview();showIntro();announce("Setup paused. Your confirmed readings are saved.");};
$("record").onclick=async()=>{
  if(!camera||preview!=="ready"||taking||pending||busy)return;
  const version=++takeVersion,step=currentStep();
  taking=true;updateControls();$("finish-take").focus();
  $("take-status").textContent="Mouth the words now. Select Finish take when you’re done. The take ends after 12 seconds.";
  try{
    const result=await camera.capture();
    if(version!==takeVersion)return;
    pending={stepId:step.id,signature:result.signature};taking=false;updateControls();
    $("take-status").textContent="Did you mouth the words shown? Save this reading to confirm it, or try again.";
    $("save").focus();
  }catch(error){
    if(version!==takeVersion)return;
    taking=false;updateControls();
    $("take-status").textContent=error.message||"This take could not be read. Try another take.";
    $("record").focus();
  }
};
$("finish-take").onclick=()=>{if(taking)camera?.finish();};
$("cancel-take").onclick=()=>{
  takeVersion++;taking=false;camera?.cancel();updateControls();
  $("take-status").textContent="Take cancelled. You can start a new take.";$("record").focus();
};
$("retry").onclick=()=>{
  pending=null;updateControls();
  $("take-status").textContent=preview==="ready"?"Start a new take whenever you’re ready.":"Open the camera for a new take.";
  $(preview==="ready"?"record":"open-camera").focus();
};
$("save").onclick=()=>accountAction(async()=>{
  if(!pending||pending.stepId!==currentStep()?.id)return;
  const {account:updated}=await request("calibration",{method:"POST",owner:account.id,body:{...pending,confirmed:true}});
  account=updated;pending=null;
  if(account.mode==="calibrated"){
    stopPreview();notifyTabs();showSummary();return;
  }
  describeStep();updateControls();
  $("take-status").textContent=preview==="ready"?"Reading saved. Start a take for the next prompt.":"Reading saved. Open the camera for the next prompt.";
  $("practice-title").focus({preventScroll:true});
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
