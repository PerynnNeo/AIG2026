"""Probe the production ORT setup with a two-float ONNX graph and no webcam or speech model."""
import json
from playwright.sync_api import expect, sync_playwright
from browser_account import prepare_disposable_account
from qa_server import temporary_rentak_server


def tiny_add_model():
    # Protobuf fields in this graph use single-byte tags, lengths and dimensions.
    def message(tag, value):
        if isinstance(value, str):
            value = value.encode()
        assert len(value) < 128
        return bytes([tag * 8 + 2, len(value)]) + value

    def integer(tag, value):
        return bytes([tag * 8, value])

    def tensor(name):
        shape = message(1, integer(1, 2))
        tensor_type = integer(1, 1) + message(2, shape)  # FLOAT[2]
        return message(1, name) + message(2, message(1, tensor_type))

    node = message(1, "x") + message(1, "x") + message(2, "y") + message(4, "Add")
    graph = message(1, node) + message(2, "tiny_add") + message(11, tensor("x")) + message(12, tensor("y"))
    return integer(1, 8) + message(7, graph) + message(8, integer(2, 13))


PROBE = """
import {createReaderSession} from './onnx-runtime.js';
self.onmessage=async({data})=>{
  let helpers=0, blocked=false;
  const BrowserWorker=self.Worker;
  self.Worker=class extends BrowserWorker {
    constructor(...args){
      if(data.block && !blocked){blocked=true;throw new DOMException('pthread Worker blocked by this probe','SecurityError');}
      super(...args); helpers++;
    }
  };
  try {
    const {session,ort,runtimeInfo}=await createReaderSession(Uint8Array.from(data.model));
    const x=new ort.Tensor('float32',Float32Array.of(2,4),[2]);
    const result=await session.run({x});
    const values=Array.from(result.y.data);
    x.dispose(); result.y.dispose(); await session.release();
    self.postMessage({runtimeInfo,values,helpers,blocked,hardwareConcurrency:navigator.hardwareConcurrency});
  } catch(error){ self.postMessage({error:String(error.message||error)}); }
};
"""


def main():
    with temporary_rentak_server() as origin:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch()
            try:
                context = browser.new_context()
                prepare_disposable_account(context, origin)
                context.route("**/__runtime-probe.mjs", lambda route: route.fulfill(
                    content_type="text/javascript", headers={"Cross-Origin-Embedder-Policy":"credentialless"}, body=PROBE))
                context.route("**/__plain-static-kit.html", lambda route: route.fulfill(
                    content_type="text/html",body="<!doctype html><title>Static kit fallback</title>"))
                page = context.new_page()
                for single, block in [(False,False), (True,False), (False,True)]:
                    page.goto(origin + ("/__plain-static-kit.html" if single else "/live.html"))
                    assert page.evaluate("crossOriginIsolated") == (not single)
                    result = page.evaluate("""({model,single,block})=>new Promise((resolve,reject)=>{
                      const w=new Worker('/__runtime-probe.mjs',{type:'module'});
                      const timer=setTimeout(()=>{w.terminate();reject(Error('Probe timed out.'));},90000);
                      w.onmessage=e=>{clearTimeout(timer);w.terminate();resolve(e.data);};
                      w.onerror=e=>{clearTimeout(timer);w.terminate();reject(Error(e.message));};
                      w.postMessage({model,single,block});
                    })""", {"model":list(tiny_add_model()), "single":single, "block":block})
                    print(json.dumps(result), flush=True)
                    assert result.get("values") == [4,8], result
                    threads = result["runtimeInfo"]["threads"]
                    if block and result["hardwareConcurrency"] >= 4:
                        assert result["blocked"] and result["runtimeInfo"]["fallback"] and threads == 1, result
                    elif not single and result["hardwareConcurrency"] >= 4:
                        assert threads > 1 and result["helpers"] > 0, result
                    else:
                        assert threads == 1 and result["helpers"] == 0, result
                with page.expect_popup() as opened:
                    page.locator("#call-audience").click()
                audience = opened.value
                expect(audience.locator("#arm")).to_be_enabled()
                assert audience.evaluate("crossOriginIsolated && window.opener !== null")
                audience.locator("#arm").click()
                expect(audience.locator("#status")).to_contain_text("Audio enabled")
                page.locator("#setup").click()
                page.locator("#tone").click()
                expect(page.locator("#route-note")).to_contain_text("tone played", timeout=12000)
                print("Audience opener, transferred MessagePort and isolated tab audio verified.", flush=True)
                # The tracker is lightweight. Never request the 203 MB recognition graph or voice weights here.
                compatibility = page.evaluate("""async()=>{
                  const {prepareTracker}=await import('./sentence-camera.js');
                  const {LIP_ROOT}=await import('./sentence-signal.js');
                  const tracker=await prepareTracker();
                  const canvas=document.createElement('canvas');
                  const output=tracker.detector.detectForVideo(canvas,performance.now()); tracker.detector.close();
                  const tokens=await (await fetch(LIP_ROOT+'/tokens.json',{credentials:'omit'})).json();
                  const voiceWorker=await new Promise((resolve,reject)=>{
                    const w=new Worker('./voice-worker.js',{type:'module'});
                    const timer=setTimeout(()=>{w.terminate();reject(Error('Voice worker did not answer.'));},10000);
                    w.onmessage=({data})=>{clearTimeout(timer);w.terminate();resolve(data.type==='error' && /quiet/i.test(data.message));};
                    w.onerror=e=>{clearTimeout(timer);w.terminate();reject(Error(e.message));};
                    w.postMessage({id:1,text:'probe',reference:new Float32Array(32),rate:24000});
                  });
                  const transformers=await import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2');
                  return {tracker:Array.isArray(output.detections),vocabulary:tokens.length,voiceWorker,voiceRuntime:!!transformers.env};
                }""")
                assert compatibility == {"tracker":True,"vocabulary":5049,"voiceWorker":True,"voiceRuntime":True}, compatibility
                print(json.dumps(compatibility), flush=True)
            finally:
                browser.close()


if __name__ == "__main__":
    main()
