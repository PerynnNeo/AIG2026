const appPages=new Set(["/live.html","/wearable.html","/handover.html","/audience.html"]);

function clinicLink(hash){
  return ["#clinic","#lab","#speak"].includes(hash) || /^#(?:matched|chosen|wearable|singlecue)=[A-Za-z0-9_-]+$/.test(hash);
}

export function setupDestination(next,mode){
  const home=mode==="typing"?"/live.html#type":"/live.html";
  if(!next)return home;
  try{
    const url=new URL(next,location.origin);
    if(url.origin!==location.origin||url.username||url.password)return home;
    const path=url.pathname.toLowerCase();
    // A browser carries the original fragment onto the account-gate redirect.
    const hash=url.hash || (location.pathname==="/onboarding.html" ? location.hash : "");
    if(path==="/" || path==="/index.html" || path==="/communication.html"){
      if(clinicLink(hash))return "/communication.html"+hash;
      if(hash==="#type")return "/live.html#type";
      return home;
    }
    if(!appPages.has(path))return home;
    if(path==="/live.html" && !url.search && !hash)return home;
    return path+url.search+hash;
  }catch{return home;}
}
