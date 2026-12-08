"""Compare the full native and WASM reader on identical mouth crops, without a camera.

Use project Python for the browser (Playwright Chromium) and the native reader
venv for the native phase. The HTTP server exposes exactly the benchmark assets.
"""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import shutil
import subprocess
import sys
import threading
from time import perf_counter

ROOT = Path(__file__).resolve().parents[1]
NATIVE = ROOT / ".rentak/native"
COUNTS = [14, 32, 40]


def native(clip, provider):
    import numpy as np
    from native_reader import Reader
    frames = np.fromfile(clip, np.uint8).reshape(-1, 88, 88)
    started = perf_counter()
    reader = Reader(NATIVE, provider, 4)
    result = {"provider": provider, "loadMs": round((perf_counter()-started)*1000), "windows":[]}
    for n in COUNTS:
        if len(frames) < n:
            raise ValueError("Benchmark requires at least 40 frames.")
        times = []
        for _ in range(4):
            output, stats = reader.run(frames[:n])
            times.append(stats["modelMs"])
        result["windows"].append({"frames":n, "warmMs":times[1:], "argmax":output.argmax(-1).tolist()})
    print(json.dumps(result), flush=True)


WORKER = """
import {createReaderSession} from './onnx-runtime.js';
self.onmessage=async()=>{
  try {
    const graph=await (await fetch('/graph')).arrayBuffer(), bytes=new Uint8Array(await (await fetch('/clip')).arrayBuffer());
    const start=performance.now(), {session,ort,runtimeInfo}=await createReaderSession(graph);
    const output={runtimeInfo,loadMs:performance.now()-start,windows:[]};
    for(const n of [14,32,40]) {
      const pixels=Float32Array.from(bytes.subarray(0,n*7744),v=>(v/255-0.421)/0.165);
      const tensor=new ort.Tensor('float32',pixels,[1,1,n,88,88]), times=[];
      let best;
      for(let i=0;i<4;i++){
        const clock=performance.now(), y=(await session.run({video:tensor})).log_probs;
        times.push(performance.now()-clock);
        if(i===3)best=Array.from({length:n},(_,t)=>{
          let k=0;for(let v=1;v<5049;v++)if(y.data[t*5049+v]>y.data[t*5049+k])k=v;return k;});
        y.dispose();
      }
      tensor.dispose();output.windows.push({frames:n,warmMs:times.slice(1),argmax:best});
    }
    await session.release();self.postMessage(output);
  } catch(e) {self.postMessage({error:String(e?.message||e)});}
};
"""


def browser(clip):
    from playwright.sync_api import sync_playwright
    routes = {"/":("text/html", b"<!doctype html><title>Rentak benchmark</title>"),
              "/worker.js":("text/javascript", WORKER.encode()),
              "/graph":("application/octet-stream",NATIVE/"lipread_ctc.int8.onnx"),
              "/clip":("application/octet-stream",clip)}
    for module in ["onnx-runtime.js", "sentence-signal.js"]:
        routes["/"+module] = ("text/javascript",ROOT/"public"/module)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            if self.path not in routes:
                self.send_error(404)
                return
            mime, source = routes[self.path]
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Cross-Origin-Opener-Policy", "same-origin")
            self.send_header("Cross-Origin-Embedder-Policy", "credentialless")
            self.send_header("Content-Length", str(len(source) if isinstance(source,bytes) else source.stat().st_size))
            self.end_headers()
            if isinstance(source,bytes):
                self.wfile.write(source)
            else:
                with source.open("rb") as stream:
                    shutil.copyfileobj(stream,self.wfile)

    with ThreadingHTTPServer(("127.0.0.1",0), Handler) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with sync_playwright() as p:
                browser = p.chromium.launch()
                page = browser.new_page()
                page.goto("http://127.0.0.1:"+str(server.server_port))
                result = page.evaluate("""()=>new Promise((resolve,reject)=>{
                  const w=new Worker('/worker.js',{type:'module'});
                  const timeout=setTimeout(()=>{w.terminate();reject(Error('WASM benchmark timed out'));},150000);
                  w.onmessage=e=>{clearTimeout(timeout);w.terminate();resolve(e.data)};
                  w.onerror=e=>{clearTimeout(timeout);w.terminate();reject(Error(e.message))};w.postMessage({});
                })""")
                browser.close()
                if "error" in result:
                    raise RuntimeError(result["error"])
                return result
        finally:
            server.shutdown()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--clip",type=Path,default=ROOT/".rentak/eval/lrs3/clip-0.u8")
    parser.add_argument("--provider", choices=["cpu","directml","cached-cpu"])
    parser.add_argument("--browser-only", action="store_true")
    args = parser.parse_args()
    if args.provider:
        native(args.clip,args.provider)
    elif args.browser_only:
        print(json.dumps(browser(args.clip)),flush=True)
    else:
        exe = NATIVE/"venv"/("Scripts/python.exe" if sys.platform=="win32" else "bin/python")
        results = [json.loads(subprocess.check_output([exe,__file__,"--clip",args.clip,"--provider",prov]))
                   for prov in (["cpu","directml"] if sys.platform=="win32" else ["cpu"])]
        results.append(browser(args.clip))
        print(json.dumps(results,indent=2))
