import {LIP_ROOT,SIDE,MAX_SECONDS,FPS} from "./sentence-signal.js";
import {createReaderSession,preloadReaderRuntime} from "./onnx-runtime.js";
import {openNativeReader} from "./native-reader.js";

import {decodeVisualWindow} from "./visual-decode.js";

const checksums={
  "lipread_ctc.int8.onnx":"da02d72ee472eb3d7d50f7dd309bfe81973acb4cac8bb770dd86aa97872f195b",
  "tokens.json":"97f0f20cfebadaf51f7cdb9e7a26835fa0fbd6a956701434e899a4f9934d979c"
};
export function normalize(pixels){
  const normalized=new Float32Array(pixels.length);
  for(let i=0;i<pixels.length;i++)normalized[i]=(pixels[i]/255-0.421)/0.165;
  return normalized;
}
async function verifiedFile(name,status){
  const url=LIP_ROOT+"/"+name;
  let cache;
  try{cache=await caches.open("silent-speech-vsr-9359b25");}catch{}
  let cached;try{cached=await cache?.match(url);}catch{}
  for(const fromCache of cached?[true,false]:[false]){
    const response=fromCache?cached:await fetch(url,{credentials:"omit"});
    if(!response.ok)throw Error("Could not download "+name+" (HTTP "+response.status+"). Check the network and try again.");
    let buf;
    if(!fromCache && name.endsWith(".onnx") && response.body){
      const reader=response.body.getReader(),parts=[];let bytes=0,last=0;
      for(;;){
        const {value,done}=await reader.read();
        if(done)break;
        bytes+=value.byteLength;parts.push(value);
        if(bytes>256000000){await reader.cancel();throw Error("The download exceeded the expected model size.");}
        if(bytes-last>=5000000){status("Downloading reader · "+Math.round(bytes/1000000)+" / 203 MB");last=bytes;}
      }
      const joined=new Uint8Array(bytes);let pos=0;
      for(const part of parts){joined.set(part,pos);pos+=part.length;}
      buf=joined.buffer;
    }else{buf=await response.arrayBuffer();}
    const bytes=new Uint8Array(await crypto.subtle.digest("SHA-256",buf));
    const digest=Array.from(bytes,n=>n.toString(16).padStart(2,"0")).join("");
    if(digest!==checksums[name]){
      if(fromCache){try{await cache.delete(url);}catch{}continue;}
      throw Error("The downloaded reader file failed its integrity check. Retry on a stable connection.");
    }
    if(!fromCache && cache){try{await cache.put(url,new Response(buf));}catch{}}
    return buf;
  }
}
let ready;
let checked;
async function checkBackend(session,ort){
  if(!checked)checked=(async()=>{
    const count=25;
    const input=new ort.Tensor("float32",new Float32Array(count*SIDE*SIDE),[1,1,count,SIDE,SIDE]);
    let result;
    try{
      result=await session.run({video:input});
      const output=result.log_probs;
      if(!output||output.dims.at(-1)!==5049||output.data.length!==count*5049||!output.data.some(Number.isFinite)){
        throw Error("The local runtime could not evaluate the sentence model.");
      }
    }finally{input.dispose();if(result)for(const tensor of Object.values(result))tensor.dispose();}
  })().catch(e=>{checked=null;throw e;});
  return checked;
}
async function loadBrowserReader(status){
    status("Preparing the local sentence reader…");
    const [firstRuntime,model,dict]=await Promise.all([
      preloadReaderRuntime(),verifiedFile("lipread_ctc.int8.onnx",status),verifiedFile("tokens.json",status)
    ]);
    const {session,ort,runtimeInfo}=await createReaderSession(model,status,{firstRuntime});
    const tokens=JSON.parse(new TextDecoder().decode(dict));
    if(!Array.isArray(tokens)||tokens.length!==5049||!session.inputNames.includes("video")||!session.outputNames.includes("log_probs")){
      await session.release();throw Error("The installed reader has an incompatible model or vocabulary.");
    }
    return {session,tokens,ort,runtimeInfo};
}
async function loadReader(status){
  if(!ready)ready=(async()=>{
    try {
      const native=await openNativeReader(status);
      if(native)return native;
    } catch {status("Starting the on-device browser reader…");}
    return loadBrowserReader(status);
  })().catch(err=>{ready=null;throw err;});
  return ready;
}
async function inferBrowser(reader,pixels,count){
  const start=performance.now();
  const input=new reader.ort.Tensor("float32",normalize(new Uint8Array(pixels)),[1,1,count,SIDE,SIDE]);
  const normalizedAt=performance.now();
  let result;
  try {
    result=await reader.session.run({video:input});
    return {data:result.log_probs.data,dims:result.log_probs.dims,
      timing:{normalizeMs:normalizedAt-start,modelMs:performance.now()-normalizedAt},
      dispose:()=>Object.values(result).forEach(tensor=>tensor.dispose())};
  } finally {input.dispose();}
}
async function infer(reader,pixels,count,sequence,status,attention=false){
  if(reader.infer){
    try{return {...await reader.infer(pixels,count,sequence,attention),runtimeInfo:reader.runtimeInfo};}
    catch(error) {
      if(error.busy)throw error;
      status("Native inference was interrupted. Opening the browser reader on this computer…");
      ready=loadBrowserReader(status).catch(error=>{ready=null;throw error;});
      reader=await ready;
    }
  }
  return {...await inferBrowser(reader,pixels,count),runtimeInfo:reader.runtimeInfo};
}
export async function handleReaderMessage(data,post,load=loadReader){
  const {id,type,count,pixels}=data;
  const status=message=>post({id,type:"progress",message});
  try{
    const reader=await load(status);
    const {session,tokens,ort,runtimeInfo}=reader;
    if(type==="load"){
      if(data.verifyBackend===false){
        post({id,type:"result",value:{runtimeInfo}});return;
      }
      status("Checking the reader on a one-second numerical input…");
      if(reader.infer) {
        const checked=await infer(reader,new Uint8Array(25*SIDE*SIDE).fill(107),25,null,status);
        checked.dispose?.();
      } else await checkBackend(session,ort);
      post({id,type:"result",value:true});return;
    }
    if(type!=="decode"||!Number.isInteger(count)||count<2||count>MAX_SECONDS*FPS||pixels?.byteLength!==count*SIDE*SIDE)throw Error("The reader did not receive a complete mouth sequence.");
    status("Reading the mouth sequence on this device…");
    const started=performance.now();
    let output;
    try{
      output=await infer(reader,pixels,count,data.sequence,status,data.attention===true && data.rerank===true);
      const inferredAt=performance.now();
      const value=output.reading ?? await decodeVisualWindow(output.data,output.dims,tokens,{
        alternatives:data.alternatives===true,rerank:data.rerank===true
      });
      const decodedAt=performance.now();
      post({id,type:"result",value:{...value,elapsed:decodedAt-started,
        ...output.timing,runtimeInfo:output.runtimeInfo,decodeMs:output.timing?.finalDecodeMs ?? decodedAt-inferredAt}});
    }finally{
      output?.dispose?.();
    }
  }catch(err){post({id,type:"error",message:err?.message||"The device could not run the sentence reader."});}
}
if(typeof WorkerGlobalScope!=="undefined" && self instanceof WorkerGlobalScope)
  self.onmessage=({data})=>handleReaderMessage(data,msg=>self.postMessage(msg));

