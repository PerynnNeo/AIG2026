import {stepsForAccount} from "./onboarding-plan.js";

const dialog=document.getElementById("setup-roadmap");
const introTrigger=document.getElementById("show-roadmap");
const completionTrigger=document.getElementById("show-completion-roadmap");
const dismissed=new Set();
let storageKey;
let trigger=introTrigger;

for(const opener of [introTrigger,completionTrigger])opener.addEventListener("click",()=>dialog.showModal());
function rememberDismissal(){
  dismissed.add(storageKey);
  try{sessionStorage.setItem(storageKey,"1");}catch{ /* Remember in this page if storage is disabled. */ }
}
dialog.addEventListener("submit",rememberDismissal);
dialog.addEventListener("cancel",rememberDismissal);
for(const id of ["roadmap-voice-link","roadmap-skip"]){
  document.getElementById(id).addEventListener("click",rememberDismissal);
}
document.getElementById("close-roadmap").addEventListener("click",()=>{
  rememberDismissal();dialog.close();
});
dialog.addEventListener("close",()=>{
  trigger.focus({preventScroll:true});
});

export function showSetupRoadmap(account,{next,afterSave=false}={}){
  const completed=account.completedSteps;
  const steps=stepsForAccount(account);
  const total=steps.length;
  const finished=Boolean(next);
  trigger=finished?completionTrigger:introTrigger;
  storageKey="asecondvoice.setupOverview."+account.id+(finished?".complete."+completed:"");
  document.getElementById("roadmap-title").textContent=finished?"Reading setup complete":"Your setup";
  const progress=document.getElementById("roadmap-progress");
  if(finished){
    progress.textContent=completed<total
      ? `${completed} readings completed. You can add ${total-completed} extra readings later.`
      : `All ${total} readings complete.`;
    document.getElementById("roadmap-voice-link").href=next==="/live.html"?"/voice-setup.html":
      "/voice-setup.html?"+new URLSearchParams({next});
    const skip=document.getElementById("roadmap-skip");
    skip.href=next;skip.textContent=next==="/live.html"?"Skip to Live":"Skip voice setup and continue";
  }else{
    progress.textContent=completed?`${completed} of ${total} readings saved. Pick up where you left off.`:
      `${total} readings · pause whenever you like`;
  }
  document.getElementById("dismiss-roadmap").hidden=finished;
  document.getElementById("roadmap-personal").hidden=finished;
  document.getElementById("dismiss-roadmap").toggleAttribute("autofocus",!finished);
  document.getElementById("roadmap-voice-link").toggleAttribute("autofocus",finished);
  document.getElementById("roadmap-next").hidden=!finished;
  const voice=document.getElementById("roadmap-voice");
  if(finished)voice.setAttribute("aria-current","step");
  else voice.removeAttribute("aria-current");
  voice.querySelector("span").textContent=finished?"Continue to voice setup or skip this step.":"After reading practice, you can continue to voice setup.";
  for(const [kind,id] of [["phrase","roadmap-phrases"],["paragraph","roadmap-paragraph"]]){
    const stage=document.getElementById(id);
    const count=steps.filter(step=>step.kind===kind).length;
    const saved=steps.slice(0,completed).filter(step=>step.kind===kind).length;
    stage.dataset.done=String(finished||saved===count);
    stage.querySelector("span").textContent=finished?`${saved} readings completed.`:kind==="phrase"
      ? `Save two examples of how you mouth each prompt for Live. ${saved} of ${count} saved.`
      : `Mouth one sentence at a time. ${saved} of ${count} saved.`;
    if(!finished&&steps[completed]?.kind===kind)stage.setAttribute("aria-current","step");
    else stage.removeAttribute("aria-current");
  }
  if(!afterSave){
    try{if(sessionStorage.getItem(storageKey))return;}catch{ /* Fall back to this page's set. */ }
    if(dismissed.has(storageKey))return;
  }
  if(!dialog.open)dialog.showModal();
}
