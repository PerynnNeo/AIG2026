"""Replay aligned crops or full-face videos in Live. Use --device-speech for muted voice timing."""
import argparse
import base64
import json
import os
from pathlib import Path
import shutil
import statistics
import subprocess
import tempfile

from playwright.sync_api import sync_playwright
from browser_account import prepare_disposable_account, sign_in_test_account

ROOT = Path(__file__).resolve().parents[1]
TRACKER = """
const points=[[19,15],[69,15],[44,29],[44,44]];
export function getPoints(){return points;}
export function needsDetailReview(){return false;}
export async function prepareTracker(){return {landmarks:points,detector:{detectForVideo:()=>({detections:[{}]})}};}
"""
# The four fixed points give the unmodified 88x88 cropper an identity transform.
REPLAY = """
({bytes,count})=>{
  const crops=Uint8Array.from(atob(bytes),c=>c.charCodeAt(0));
  const bench=window.bench={events:[],clock:null,done:false};
  const record=e=>queueMicrotask(()=>{
    const {kind,decision,resultAgeMs,modelMs}=e.detail;
    if(bench.clock===null)return;
    const element=kind==='draft'?'draft':'caption';
    bench.events.push({kind,decision,text:kind==='drop'?'':document.getElementById(element).textContent,
      ms:Math.round(performance.now()-bench.clock),resultAgeMs,modelMs});
    if(kind==='final'||kind==='drop')bench.done=true;
  });
  window.addEventListener('rentak:reading',record);
  window.rentakReplay={hasClip:()=>true,openCamera:async()=>{
    const track=new MediaStreamTrackGenerator({kind:'video'}),writer=track.writable.getWriter();
    const image=new ImageData(88,88);
    for(let i=3;i<image.data.length;i+=4)image.data[i]=255;
    let n=0,busy=false;
    const tick=async()=>{
      if(busy||track.readyState==='ended')return;
      busy=true;
      const i=bench.clock===null?0:Math.min(count-1,Math.floor((performance.now()-bench.clock)/40));
      const offset=i*88*88;
      for(let p=0;p<88*88;p++)image.data[4*p]=image.data[4*p+1]=image.data[4*p+2]=crops[offset+p];
      const frame=new VideoFrame(image.data,{format:"RGBA",codedWidth:88,codedHeight:88,timestamp:n++*40000});
      try {await writer.write(frame);}catch{}finally{frame.close();busy=false;}
    };
    const timer=setInterval(tick,40);
    bench.cleanup=()=>{clearInterval(timer);window.removeEventListener('rentak:reading',record);};
    return new MediaStream([track]);
  }};
}
"""

VOICE_WINDOW_MS = 1800
VOICE_DRAIN_MS = 15000


def configure_output(page, args):
    radios = page.locator("input[name='speech-mode']")
    if radios.count():
        mode = args.release_mode or ("predictive" if args.immediate else "continuous")
        if args.immediate and mode != "predictive":
            raise ValueError("Immediate private previews require Predictive speech on this build.")
        selected = page.locator(f"#speech-mode-{mode}")
        if not selected.count():
            raise ValueError(f"This build has no {mode!r} speech mode. Choose continuous or predictive.")
        selected.check()
    else:
        # Archived overlays used a five-option selector and a separate preview checkbox.
        timing = page.locator("#predictive-enabled")
        modes = timing.locator("option").evaluate_all("(items)=>items.map(o=>o.value)")
        requested = args.release_mode or "continuous"
        if requested in modes:
            timing.select_option(requested)
        elif args.device_speech or requested != "continuous":
            raise ValueError(f"This historical build has no {requested!r} speech mode.")
        mode = timing.input_value()
        if args.immediate:
            page.locator("#fast-preview").check()
    page.click("#setup")
    provider = "device" if args.device_speech else "captions"
    providers = page.locator("#voice-provider option").evaluate_all("(items)=>items.map(o=>o.value)")
    if provider in providers:
        page.select_option("#voice-provider", provider)
    elif provider == "captions" and mode != "continuous":
        # Historical builds start with voice disabled and offer no captions
        # provider. Avoid enabling any voice, even before the first clip.
        if page.locator("#voice-toggle").get_attribute("aria-pressed") == "true":
            page.click("#enable")
    else:
        raise RuntimeError(f"This build cannot select the requested {provider!r} voice provider.")
    if args.device_speech:
        page.wait_for_function("Array.from(document.querySelector('#device-speaker').options).some(o=>o.value)")
        page.evaluate("""()=>{
          const speak=speechSynthesis.speak.bind(speechSynthesis);
          speechSynthesis.speak=u=>{
            u.volume=0;
            const requests=window.deviceRequests;
            const request={text:u.text, requestedAtMs:performance.now(), startedAtMs:null, error:null};
            requests?.push(request);
            u.addEventListener('start',()=>request.startedAtMs=performance.now(),{once:true});
            u.addEventListener('error',e=>request.error=e.error,{once:true});
            speak(u);
          };
        }""")
        if not radios.count() and mode != "continuous":
            page.click("#enable")
            page.wait_for_function("document.querySelector('#voice-toggle').getAttribute('aria-pressed')==='true'")
    page.locator("#settings .close").click()
    if not args.device_speech:
        page.wait_for_function("document.querySelector('#voice-toggle').getAttribute('aria-pressed')==='false'")
    return mode


def init_audio_trace(page):
    page.evaluate("""()=>{
      window.audioEvents=[]; window.deviceRequests=[];
      for(const type of ['timing','playback'])window.addEventListener('rentak:'+type,e=>{
        const {kind,jobId,playbackAttempt,stage,firstVoiceMs,provider,phraseId,atMs}=e.detail;
        if(jobId)window.audioEvents.push({kind,jobId,playbackAttempt,stage,firstVoiceMs,provider,phraseId,atMs});
      });
    }""")


def audio_result(page, device_speech):
    result = page.evaluate("""()=>({
      voice_enabled:document.querySelector('#voice-toggle').getAttribute('aria-pressed')==='true',
      voice_provider:document.querySelector('#voice-provider').value,
      audio_events:window.audioEvents, device_requests:window.deviceRequests
    })""")
    if not device_speech and (result["voice_enabled"] or result["audio_events"] or result["device_requests"]):
        raise RuntimeError("Captions-only replay unexpectedly attempted voice playback.")
    return result


def drain_device_audio(page, observed_events, timeout_ms=VOICE_DRAIN_MS):
    """Wait for jobs already queued at the observation cutoff before switching clips."""
    queued = [{"jobId": event["jobId"], "playbackAttempt": event.get("playbackAttempt")}
              for event in observed_events if event["kind"] == "queued"]
    return page.evaluate("""async ({queued, timeout})=>{
      const key=job=>JSON.stringify([job.jobId, job.playbackAttempt ?? null]);
      const jobs=new Map(queued.map(job=>[key(job),job]));
      const terminal=new Set(['playback-end','cancelled','failed']);
      const pending=()=>{
        const settled=new Set(window.audioEvents.filter(e=>terminal.has(e.kind)).map(key));
        return [...jobs].filter(([id])=>!settled.has(id)).map(([,job])=>job);
      };
      const start=performance.now();
      const deadline=start+timeout;
      let open=pending();
      while(open.length && performance.now()<deadline){
        await new Promise(resolve=>setTimeout(resolve,Math.min(50,deadline-performance.now())));
        open=pending();
      }
      const started=window.deviceRequests.filter(r=>r.startedAtMs!=null)
        .sort((a,b)=>a.startedAtMs-b.startedAtMs);
      return {all_settled:open.length===0, queued_count:jobs.size, pending_jobs:open,
              waited_ms:Math.round(performance.now()-start), started_device_texts:started.map(r=>r.text)};
    }""", {"queued": queued, "timeout": timeout_ms})


def run(args, directory):
    webroot = directory / "public"
    data = json.loads(args.manifest.read_text())
    shutil.copytree(ROOT / "public", webroot, dirs_exist_ok=True)
    if args.overlay:
        shutil.copytree(args.overlay, webroot, dirs_exist_ok=True)
    (webroot / "sentence-camera.js").write_text(TRACKER)
    # Use the same digest-verified local weights in a cold browser profile.
    for file in ["tokens.json", "lipread_ctc.int8.onnx"]:
        os.link(ROOT / ".rentak/native" / file, webroot / file)
    signal = webroot / "sentence-signal.js"
    js = signal.read_text(encoding="utf-8").splitlines()
    js[0] = 'export const LIP_ROOT = self.location.origin;'
    signal.write_text("\n".join(js), encoding="utf-8")
    command = ("import {createRentakServer} from './server.mjs';"
               "import {createNativeReader} from './server/native-reader.mjs';"
               "const nativeReader=createNativeReader({project:process.cwd(),directory:process.argv[3],"
               "disabled:process.env.RENTAK_NATIVE==='0'});"
               "const s=createRentakServer({publicDir:process.argv[1],stateDir:process.argv[2],nativeReader});"
               "s.listen(0,'127.0.0.1',()=>console.log(s.address().port));")
    proc = subprocess.Popen(["node", "--input-type=module", "-e", command, str(webroot),
                             str(directory / "state"), str(ROOT / ".rentak/native")],
                            cwd=ROOT, stdout=subprocess.PIPE, text=True,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    rows = []
    try:
        url = f"http://127.0.0.1:{int(proc.stdout.readline())}/live.html"
        with sync_playwright() as p:
            browser = p.chromium.launch(channel=args.browser, args=["--autoplay-policy=no-user-gesture-required","--mute-audio"])
            page = browser.new_page()
            prepare_disposable_account(page.context, url)
            page.on("pageerror", lambda e: print("Page error:", e, flush=True))
            page.goto(url)
            mode = configure_output(page,args)
            init_audio_trace(page)
            for clip in data["clips"][:args.clips]:
                buf = (args.manifest.parent / clip["file"]).read_bytes()
                page.evaluate(REPLAY, {"bytes": base64.b64encode(buf).decode(), "count": clip["frames"]})
                page.evaluate("window.audioEvents=[];window.deviceRequests=[]")
                page.click("#start")
                try:
                    page.wait_for_function("document.querySelector('#capture-state').classList.contains('live') || document.querySelector('#capture-state').textContent==='Stopped'",
                                           timeout=120000)
                    if page.locator("#capture-state").inner_text()=="Stopped":
                        raise RuntimeError(page.locator("#session-status").inner_text())
                except Exception:
                    print(page.locator("#session-status").inner_text(), flush=True)
                    raise
                page.wait_for_timeout(500)  # A still mouth supplies ordinary pre-roll.
                page.evaluate("bench.clock=performance.now()")
                page.wait_for_timeout(clip["frames"] * 40 + 850)
                try:
                    page.wait_for_function("bench.done", timeout=20000)
                except Exception:
                    pass  # Keep abstentions and timeouts in the denominator.
                if args.device_speech:
                    page.wait_for_timeout(VOICE_WINDOW_MS)
                audio = audio_result(page,args.device_speech)
                page.click("#stop")
                page.wait_for_selector("#start:visible", timeout=30000)
                result = page.evaluate("""()=>{bench.cleanup();return {events:bench.events,
                    runtime:document.querySelector('#reader-runtime').textContent};}""")
                text_reads = [e for e in result["events"] if e["text"] and e["kind"] in ("draft","final")]
                target = clip["reference"].lower().split()[0]
                first = text_reads[0] if text_reads else {}
                correct = next((e for e in text_reads if e["text"].lower().split()[0] == target), {})
                final = next((e for e in result["events"] if e["kind"] == "final"), {})
                row = dict(id=clip["id"], reference=clip["reference"].strip(), first_ms=first.get("ms"),
                           first_text=first.get("text"), correct_first_word_ms=correct.get("ms"),
                           final_delay_ms=final.get("resultAgeMs"), release_mode=mode, **audio, **result)
                rows.append(row)
                print(json.dumps({k:v for k,v in row.items() if k!="events"}), flush=True)
            browser.close()
    finally:
        proc.terminate()
        proc.wait(timeout=10)
    if args.output:
        args.output.write_text(json.dumps(rows, indent=2), encoding="utf-8")
    for key in ["first_ms", "correct_first_word_ms", "final_delay_ms"]:
        values=[row[key] for row in rows if row[key] is not None]
        print(key, "median", round(statistics.median(values)) if values else None, "observed", len(values), "/", len(rows))

def full_face(args):
    """Use the real tracker, real file picker, and the server the speaker will open."""
    rows=[]
    with sync_playwright() as p:
        browser=p.chromium.launch(channel=args.browser,args=["--mute-audio"])
        page=browser.new_page()
        sign_in_test_account(page.context, args.url)
        page.goto(args.url)
        mode = configure_output(page,args)
        init_audio_trace(page)
        page.evaluate("""()=>{
          window.events=[];
          for(const type of ['reading','timing','playback'])window.addEventListener('rentak:'+type,e=>queueMicrotask(()=>{
            const event=e.detail;
            const id=type==='playback'?'aud-final':event.kind==='draft'?'draft':'caption';
            window.events.push({...event,text:document.getElementById(id).textContent});
          }));
        }""")
        for name,reference in json.loads(args.full_face.read_text()).items():
            source=args.full_face.parent/name
            if not source.suffix:
                source=source.with_suffix(".mp4")
            page.set_input_files("#replay-file",source)
            page.evaluate("window.events=[];window.audioEvents=[];window.deviceRequests=[]")
            page.click("#start")
            page.wait_for_function("window.events.some(e=>e.kind==='reader-ready') || document.querySelector('#capture-state').textContent==='Stopped'",timeout=120000)
            if page.locator("#capture-state").inner_text()=="Stopped":
                raise RuntimeError(page.locator("#session-status").inner_text())
            page.wait_for_selector("#start:visible",timeout=30000)
            if args.device_speech:
                page.wait_for_timeout(VOICE_WINDOW_MS)
            events=page.evaluate("window.events")
            first=next((e for e in events if e["kind"]=="first-caption"),{})
            final=[e for e in events if e["kind"]=="final"]
            row={"clip":name,"reference":reference,"first_private_ms":first.get("firstCaptionMs"),
                 "final":" ".join(e["text"] for e in final),"final_delays_ms":[e["resultAgeMs"] for e in final],
                 "first_voice_ms":next((e["firstVoiceMs"] for e in events if e.get("firstVoiceMs") is not None),None),
                 "spoken_captions":[e["text"] for e in events if e.get("kind")=="start" and e.get("releaseKind")],
                 "issues":[e.get("decision") for e in events if e["kind"]=="drop"],
                 "runtime":page.locator("#reader-runtime").text_content(),
                 "release_mode":mode,"final_decisions":[e.get("decision") for e in final],
                 **audio_result(page,args.device_speech)}
            if args.device_speech:
                row["audio_drain"] = drain_device_audio(page, row["audio_events"])
            print(json.dumps(row),flush=True)
            rows.append(row)
        browser.close()
    if args.output:
        args.output.write_text(json.dumps(rows,indent=2),encoding="utf-8")


if __name__ == "__main__":
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--manifest", type=Path, default=ROOT/".rentak/eval/lrs3/manifest.json")
    ap.add_argument("--clips", type=int, default=8)
    ap.add_argument("--immediate", action="store_true", help="Use Predictive speech for immediate previews, or the preview checkbox in an older build")
    ap.add_argument("--overlay", type=Path, help="Source files from a baseline checkout")
    ap.add_argument("--output", type=Path)
    ap.add_argument("--full-face",type=Path,help="JSON map of video filenames or MP4 stems to references, beside the video files")
    ap.add_argument("--url",default="http://127.0.0.1:3000/live.html",
                    help="Running local Live page for full-face replay. Sign in using RENTAK_TEST_USERNAME and RENTAK_TEST_PASSWORD.")
    ap.add_argument("--device-speech",action="store_true",help="Measure muted installed device speech during replay")
    ap.add_argument("--release-mode",choices=["continuous","predictive","incremental","final"],help="Speech timing during replay (incremental and final require a historical build)")
    ap.add_argument("--browser",default=None,help="Installed browser channel, e.g. msedge for Windows voices or H.264 playback")
    args=ap.parse_args()
    if args.full_face:
        full_face(args)
    else:
        with tempfile.TemporaryDirectory(dir=ROOT/".rentak/eval") as tmp:
            run(args, Path(tmp))
