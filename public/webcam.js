// Acquisition ends when a live video track is returned. The caller then owns
// that stream, including the wait for a first frame and cleanup on exit.
const timing = {discoveryMs:1200, startupMs:8000, permissionMs:60000};
const infrared = /(?:\binfra[ -]?red\b|\bir(?:\b|camera)|\bdepth\b|windows hello|\btof\b)/i;
const virtual = /(?:\bvirtual|\bobs\b|\bndi\b|snap camera|manycam|mmhmm|xsplit|chromacam)/i;
const color = /\b(?:rgb|colou?r)\b/i;

function rank(device) {
  const label = device.label || "";
  if (infrared.test(label)) return 4;
  if (virtual.test(label)) return 3;
  if (!label) return 2;
  return color.test(label) ? 0 : 1;
}
export function cameraLabel(device,index=0) {
  return device?.label?.trim() || `Camera ${index+1}`;
}
const problem = (name,message) => new DOMException(message,name);
const cancelled = () => problem("AbortError","Camera start cancelled.");
const denied = () => problem("NotAllowedError",
  "Camera access is blocked. Allow Camera for this site in the address bar, then retry. On Windows, check Settings → Privacy & security → Camera if the site is already allowed.");
const unsupported = () => problem("NotSupportedError",
  "Camera capture is unavailable here. Open Rentak directly over HTTPS or localhost in desktop Chrome or Edge.");
function stopTracks(stream) {
  for(const track of stream?.getTracks?.()||[]) {
    try {track.stop();} catch { /* Continue releasing the remaining tracks. */ }
  }
}
function checkCancelled(signal) {
  if(signal?.aborted)throw cancelled();
}

// Permission and device-list APIs can themselves hang in background documents.
// Neither request starts the camera. A missing result must not prevent capture.
function inspect(query, timeout, signal, fallback) {
  return new Promise((resolve,reject)=>{
    let finished=false;
    function finish(fn,result){
      if(finished)return;
      finished=true;clearTimeout(timer);signal?.removeEventListener("abort",abort);fn(result);
    }
    const abort=()=>finish(reject,cancelled());
    const timer=setTimeout(()=>finish(resolve,fallback),timeout);
    signal?.addEventListener("abort",abort,{once:true});
    if(signal?.aborted){abort();return;}
    Promise.resolve().then(query).then(value=>finish(resolve,value),()=>finish(resolve,fallback));
  });
}
function available(devices,limit,signal) {
  return inspect(async()=>{
    if(!devices?.enumerateDevices)return [];
    const items=await devices.enumerateDevices();
    return items.filter(d=>d.kind==="videoinput").sort((a,b)=>rank(a)-rank(b));
  },limit,signal,[]);
}
function askForStream(devices,constraints,{signal,permission,known,limits,onStatus}) {
  return new Promise((resolve,reject)=>{
    let finished=false, timer;
    let awaitingChoice=permission?.state==="prompt"||(!known&&permission?.state!=="granted");
    function finish(fn,value){
      if(finished)return;
      finished=true;clearTimeout(timer);
      signal?.removeEventListener("abort",abort);
      permission?.removeEventListener?.("change",permissionChanged);
      fn(value);
    }
    const abort=()=>finish(reject,cancelled());
    function armTimer(){
      clearTimeout(timer);
      timer=setTimeout(()=>{
        if(permission?.state==="denied"){finish(reject,denied());return;}
        if(awaitingChoice){
          if(permission?.state==="granted"){awaitingChoice=false;armTimer();return;}
          const error=problem("TimeoutError","Camera permission or startup is still pending. Check the camera prompt in the address bar, then retry when ready.");
          error.pendingPermission=true;
          finish(reject,error);
        } else finish(reject,problem("TimeoutError","The camera driver did not return a video track in time."));
      },awaitingChoice?limits.permissionMs:limits.startupMs);
    }
    function permissionChanged(){
      if(permission.state==="denied"){finish(reject,denied());return;}
      if(awaitingChoice&&permission.state==="granted"){
        awaitingChoice=false;armTimer();onStatus("Permission granted. Starting the camera…");
      }
    }
    signal?.addEventListener("abort",abort,{once:true});
    permission?.addEventListener?.("change",permissionChanged);
    if(signal?.aborted){abort();return;}
    if(permission?.state==="denied"){finish(reject,denied());return;}
    if(awaitingChoice)onStatus("Allow camera access in the browser prompt. Rentak is waiting for your choice.");
    armTimer();
    // getUserMedia has no AbortSignal. If a cancelled/expired request eventually
    // succeeds, release that abandoned stream even after a retry has succeeded.
    Promise.resolve().then(()=>{
      if(finished)return null;
      return devices.getUserMedia({audio:false,video:constraints});
    }).then(stream=>{
      if(finished){stopTracks(stream);return;}
      if(!stream?.getVideoTracks?.().some(track=>track.readyState!=="ended")){
        stopTracks(stream);
        finish(reject,problem("NotReadableError","The camera returned no live video track."));return;
      }
      finish(resolve,stream);
    },error=>finish(reject,error));
  });
}
const retryable = new Set(["TimeoutError","NotReadableError","TrackStartError","OverconstrainedError","ConstraintNotSatisfiedError","AbortError"]);
function explain(error,explicit) {
  if(["NotAllowedError","PermissionDeniedError","SecurityError"].includes(error?.name))return denied();
  if(["NotFoundError","DevicesNotFoundError"].includes(error?.name))
    return problem("NotFoundError",explicit?"The selected camera is unavailable. Reconnect it or select an available camera.":"No camera was found. Connect or enable a camera, then retry.");
  if(error?.pendingPermission)return error;
  if(retryable.has(error?.name)){
    const message=explicit?"The selected camera could not start.":"Rentak could not start a visible-light camera.";
    return problem(error.name,`${message} Close apps or tabs that may be using it and check the camera shutter. Test it in the Windows Camera app, close that app, then retry or select a different camera in Rentak.`);
  }
  return error instanceof Error?error:problem("NotReadableError","Camera startup failed. Reopen this page and try an available camera.");
}

// Injectable platform services keep acquisition tests independent of real hardware.
export function createWebcamAccess({devices,permissions,limits=timing}={}) {
  const listCameras=()=>available(devices,limits.discoveryMs);
  async function openWebcam({deviceId="",signal,onStatus=()=>{},highDetail=false}={}) {
    checkCancelled(signal);
    if(!devices?.getUserMedia)throw unsupported();
    const [permission,initial]=await Promise.all([
      inspect(()=>permissions?.query?.({name:"camera"}),limits.discoveryMs,signal,null),
      available(devices,limits.discoveryMs,signal)
    ]);
    checkCancelled(signal);
    if(permission?.state==="denied")throw denied();
    const explicit=!!deviceId;
    const labelsVisible=initial.some(d=>d.label);
    const preferred=explicit?initial.find(d=>d.deviceId===deviceId):labelsVisible?initial.find(d=>d.deviceId):null;
    const firstId=deviceId||preferred?.deviceId||"";
    const ideal={width:{ideal:highDetail?1280:640},height:{ideal:highDetail?720:480},frameRate:{ideal:30}};
    const constraints=(id,settings)=>id?{...settings,deviceId:{exact:id}}:Object.keys(settings).length?settings:true;
    let known=labelsVisible, lastFailure;
    async function attempt(id,settings,message){
      checkCancelled(signal);
      if(permission?.state==="denied")throw denied();
      onStatus(message);
      try {return await askForStream(devices,constraints(id,settings),{signal,permission,known,limits,onStatus});}
      catch(error){
        checkCancelled(signal);
        if(permission?.state==="denied")throw denied();
        if(error?.pendingPermission||!retryable.has(error?.name))throw explain(error,explicit);
        lastFailure=error;
        return null;
      }
    }
    function deliver(stream){
      if(signal?.aborted){stopTracks(stream);throw cancelled();}
      return stream;
    }
    let candidates=initial, id=firstId, message=`Opening ${preferred?.label||"camera"}…`;
    const nativeTried=new Set();
    async function refresh(){
      const found=await available(devices,limits.discoveryMs,signal);
      if(found.length)candidates=found;
      known=known||candidates.some(d=>d.label);
    }
    for(let index=0;index<3;index++){
      if(index>0)nativeTried.add(id);
      const stream=await attempt(id,index===0?ideal:{},message);
      if(stream){
        if(explicit)return deliver(stream);
        let current,actualId,deviceLabel;
        try{
          const track=stream.getVideoTracks()[0];
          actualId=track.getSettings?.().deviceId||id;
          // Before permission, even two very different sensors can both be
          // anonymous. The stream must stay open while their labels are revealed.
          if(!id||!known||rank(track)>2||!track.label)await refresh();
          checkCancelled(signal);
          current=candidates.find(d=>actualId&&d.deviceId===actualId);
          deviceLabel=track.label||current?.label||"camera";
          if(rank(track)<=2&&(!current||rank(current)<=2))return deliver(stream);
        }catch(error){stopTracks(stream);throw error;}
        const conventional=candidates.filter(d=>d.deviceId&&d.deviceId!==actualId&&rank(d)<2);
        if(!conventional.length)return deliver(stream);
        // Release the IR/virtual stream before asking Windows to open its RGB
        // sibling. Some combination cameras cannot operate both simultaneously.
        stopTracks(stream);
        const replacement=conventional.find(d=>!nativeTried.has(d.deviceId));
        if(!replacement||index===2){
          lastFailure=problem("NotReadableError","The requested visible-light camera did not open.");break;
        }
        id=replacement.deviceId;known=true;
        message=`The default opened ${deviceLabel}. Switching to ${replacement.label}…`;
        continue;
      }
      if(index===2)break;
      await refresh();
      if(index===0){
        id=firstId||candidates.find(d=>d.deviceId&&rank(d)<2)?.deviceId||"";
        message="Camera startup failed. Retrying at the camera’s native settings…";
      }else{
        const next=!explicit&&candidates.find(d=>d.deviceId&&!nativeTried.has(d.deviceId)&&rank(d)<2);
        if(!next)break;
        id=next.deviceId;message=`Trying ${next.label} at its native settings…`;
      }
    }
    throw explain(lastFailure,explicit);
  }
  return {listCameras,openWebcam};
}
function browserAccess(){
  return createWebcamAccess({devices:globalThis.navigator?.mediaDevices,permissions:globalThis.navigator?.permissions});
}
export const listCameras=()=>browserAccess().listCameras();
export const PC_DEFAULT_CAMERA = "rentak:pc-default";
export function laptopCameraKey() {
  const owner = globalThis.rentakAccount?.id;
  return owner ? "rentak.user." + owner + ".rentak.laptop-camera.v1" : null;
}
// A URL overrides the owner's server setting. null selects the server setting
// without exposing its URL to the browser. undefined selects a PC camera.
export function laptopCameraSource() {
  const key = laptopCameraKey();
  if (!key) return undefined;
  let preference;
  try { preference = localStorage.getItem(key); } catch { /* Server defaults work without storage. */ }
  if (preference === PC_DEFAULT_CAMERA) return undefined;
  return preference || (globalThis.rentakAccount.configuredLaptopCamera ? null : undefined);
}
export async function openWebcam(options = {}) {
  if (!options.deviceId) {
    const url = laptopCameraSource();
    if (url !== undefined) {
      const {openLaptopCamera} = await import("./laptop-camera-stream.js");
      return openLaptopCamera(url, options);
    }
  }
  if (options.deviceId === PC_DEFAULT_CAMERA) options = {...options, deviceId:""};
  return browserAccess().openWebcam(options);
}
