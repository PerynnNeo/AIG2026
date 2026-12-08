import {ORT_ROOT} from "./sentence-signal.js";

export function readerThreadCount(platform=globalThis) {
  if (!platform.crossOriginIsolated || typeof platform.SharedArrayBuffer!=="function" ||
      typeof platform.Worker!=="function" || typeof platform.Atomics!=="object") return 1;
  const cores=Math.max(1,Number(platform.navigator?.hardwareConcurrency)||1);
  // Keep at least half the logical cores available for tracking, audio, the call and other apps.
  return Math.max(1,Math.min(4,Math.floor(cores/2)));
}

const runtimeURL=ORT_ROOT+"ort.wasm.min.mjs";
const importRuntime=url=>import(url);
export const preloadReaderRuntime=()=>importRuntime(runtimeURL);
export async function createReaderSession(model, status=()=>{}, {platform=globalThis,load=importRuntime,firstRuntime}={}) {
  const requested=readerThreadCount(platform);
  async function open(threads,isolatedRetry) {
    // Each JS module instance owns its ORT backend initialization state.
    const runtime=!isolatedRetry&&firstRuntime ? firstRuntime : await load(runtimeURL+(isolatedRetry?"?rentak-single-thread=1":""));
    const ort=runtime.default?.InferenceSession?runtime.default:runtime;
    ort.env.wasm.wasmPaths=ORT_ROOT;
    ort.env.wasm.numThreads=threads;
    status(`Starting the sentence reader · WASM · ${threads} thread${threads===1?"":"s"} configured.`);
    const session=await ort.InferenceSession.create(model,{executionProviders:["wasm"],graphOptimizationLevel:"all"});
    const actual=ort.env.wasm.numThreads;
    const runtimeInfo={backend:"wasm",threads:actual,isolated:platform.crossOriginIsolated===true,fallback:isolatedRetry || actual<threads};
    return {session,ort,runtimeInfo};
  }
  try {return await open(requested,false);}
  catch(error) {
    if(requested===1 || !/worker|pthread|thread|sharedarraybuffer|shared memory|atomics/i.test(String(error?.message||error)))throw error;
    status("Threaded startup was unavailable. Retrying the reader with one WASM thread.");
    return open(1,true);
  }
}
