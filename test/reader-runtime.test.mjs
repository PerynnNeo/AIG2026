import test from "node:test";
import assert from "node:assert/strict";
import {createReaderSession,readerThreadCount} from "../public/onnx-runtime.js";

const isolated={crossOriginIsolated:true,SharedArrayBuffer,Atomics,Worker:class{},navigator:{hardwareConcurrency:20}};
test("reader reserves CPU capacity and uses one thread without shared memory or isolation",()=>{
  assert.equal(readerThreadCount(isolated),4);
  for(const cores of [1,2,4,6]) assert.equal(readerThreadCount({...isolated,navigator:{hardwareConcurrency:cores}}),Math.max(1,Math.floor(cores/2)));
  assert.equal(readerThreadCount({...isolated,crossOriginIsolated:false}),1);
  assert.equal(readerThreadCount({...isolated,SharedArrayBuffer:undefined}),1);
  assert.equal(readerThreadCount({...isolated,Worker:undefined}),1);
});

test("blocked thread initialization retries with an independent runtime and the same model buffer",async()=>{
  const urls=[],model=Uint8Array.of(1),loaded={};
  const load=async url=>{
    urls.push(url);const env={wasm:{}};
    return {env,InferenceSession:{async create(buf){
      assert.equal(buf,model);
      if(env.wasm.numThreads>1)throw Error("Worker blocked");
      return loaded;
    }}};
  };
  const result=await createReaderSession(model,()=>{},{platform:isolated,load});
  assert.equal(result.session,loaded);assert.equal(new Set(urls).size,2);
  assert.deepEqual(result.runtimeInfo,{backend:"wasm",threads:1,isolated:true,fallback:true});
});

test("a graph error is reported directly without a second initialization",async()=>{
  let attempts=0;
  const load=async()=>({env:{wasm:{}},InferenceSession:{create(){attempts++;throw Error("unsupported graph");}}});
  await assert.rejects(createReaderSession(Uint8Array.of(0),()=>{},{platform:isolated,load}),/unsupported graph/);
  assert.equal(attempts,1);
});
