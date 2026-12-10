"""Exercise the Live review UI with existing local real-model scores. No camera, model or audio playback."""
import argparse
import json
from pathlib import Path
import re

from playwright.sync_api import sync_playwright
from browser_account import sign_in_test_account

ROOT = Path(__file__).resolve().parents[1]
READER = """
export function createLiveReader(options) {
  window.deliverWindow=options.onFinal;
  return {async start(){options.onStatus({state:'running',capturing:true});},dispose(){},stop(){}};
}
"""
OUTPUT = """
import {createLiveOutput as original} from './live-output.js?actual';
export function createLiveOutput(options){
  const output=original(options);
  window.queuedAudio=[];
  return {...output,getState:()=>({...output.getState(),enabled:true}),
    enqueue:(id,text,meta)=>{
      window.queuedAudio.push(text);
      queueMicrotask(()=>options.onLatency({id,text,meta,endToAudioMs:0}));
      return true;
    }};
}
"""
CHECK = """
async ({cases})=>{
  const {decodeVisualWindow}=await import('./visual-decode.js');
  const {normal}=await import('./live-prediction.js');
  const {reviewFinalAlternatives}=await import('./live-final-review.js');
  const {wholeClipChoices}=await import('./live-vision.js?actual');
  const tokens=await (await fetch('/__eval/tokens.json')).json();
  const el=id=>document.getElementById(id);
  const report={clips:0,privateChanges:0,heldByUI:0,queuedByUI:0,confirmedAndSpoken:0};
  for(const clip of cases){
    const scores=new Float32Array(await (await fetch('/__eval/'+clip.id+'.f32')).arrayBuffer());
    const result=await decodeVisualWindow(scores,[clip.frames,tokens.length],tokens,{rerank:true});
    const displayed=result.reviewCandidate||result;
    const duration=clip.frames/25;
    const review=reviewFinalAlternatives(displayed.words,result.hypotheses,0,duration);
    const beforeRoom=el('aud-final').textContent,beforeAudio=queuedAudio.length;
    // Inject at the final window handoff; live webcam quality/segmentation aren't measured here.
    deliverWindow({phraseId:'clip-'+clip.id,revision:1,text:result.text,rawText:result.rawText,words:result.words,
      selectionReview:result.selection.needsReview,reviewCandidate:result.reviewCandidate,
      alternateTexts:wholeClipChoices(result),finalReview:review,start:0,end:duration,readyAt:performance.now(),
      endedAt:performance.now(),latencyMs:0,staleFinal:false,coverage:1,fps:25,continues:false});
    await Promise.resolve(); // Predictive captions publish when the transport reports playback start.
    const require=(yes,msg)=>{if(!yes)throw Error('Clip '+clip.id+' '+msg);};
    require(el('caption').textContent===displayed.text,'private caption mismatch');
    if(!el('review-latest').hidden){
      report.heldByUI++;
      require(el('aud-final').textContent===beforeRoom,'private text reached room');
      require(queuedAudio.length===beforeAudio,'held reading queued audio');
    }else{
      require(!result.selection.needsReview,'review gate bypassed');
      require(normal(el('aud-final').textContent)===normal(displayed.text),'approved caption not published');
      require(queuedAudio.length===beforeAudio+1 && normal(queuedAudio.at(-1))===normal(displayed.text),
        'approved wording did not reach transport');
      report.queuedByUI++;
    }
    if(result.reviewCandidate){
      report.privateChanges++;
      require(!el('review-latest').hidden,'higher-impact alternative not held');
      el('review-latest').click();
      require(el('edit').open && el('revision').value===displayed.text,'review dialog wording incorrect');
      require(el('raw-words').textContent===result.rawText,'greedy audit lost');
      const button=Array.from(el('alternative-actions').querySelectorAll('button')).find(b=>b.textContent==='Use “'+result.rawText+'”');
      require(button,'greedy original unavailable as choice');button.click();
      require(el('revision').value===result.rawText,'original action failed');
      if(report.privateChanges%2===0) el('revision').value=displayed.text;
      const approved=el('revision').value;
      el('say-edit').click();
      require(!el('edit').open && el('aud-final').textContent===approved,'explicit confirmation not published');
      require(queuedAudio.length===beforeAudio+1 && queuedAudio.at(-1)===approved,'explicit audio mismatch');
      report.confirmedAndSpoken++;
    }
    report.clips++;
  }
  return report;
}
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--origin",default="http://127.0.0.1:3000",
                        help="Running local server. Set RENTAK_TEST_USERNAME and RENTAK_TEST_PASSWORD for a prepared test account.")
    parser.add_argument("folders",type=Path,nargs="*",default=[ROOT/".rentak/eval/lrs3",ROOT/".rentak/eval/lrs3-confirm"])
    args = parser.parse_args()
    cases = []
    files = {"tokens.json":ROOT/".rentak/native/tokens.json"}
    for folder in args.folders:
        for c in json.loads((folder/"manifest.json").read_text(encoding="utf-8"))["clips"]:
            name = c["id"]+".f32"
            if name in files or not re.fullmatch(r"\d+\.f32",name):
                raise ValueError("Study folders must contain distinct numeric IDs.")
            files[name] = folder/("clip-"+name)
            cases.append({"id":c["id"],"frames":c["frames"]})
    with sync_playwright() as pw:
        browser=pw.chromium.launch()
        page=browser.new_page()
        sign_in_test_account(page.context, args.origin)
        page.route(re.compile(r"/live-vision\.js$"),lambda route:route.fulfill(content_type="text/javascript",body=READER))
        page.route(re.compile(r"/live-output\.js$"),lambda route:route.fulfill(content_type="text/javascript",body=OUTPUT))
        page.route("**/__eval/*",lambda route:route.fulfill(path=files[route.request.url.rsplit("/",1)[1]]))
        page.goto(args.origin+"/live.html")
        page.locator("#speech-mode-predictive").check()
        page.locator("#start").click()
        page.wait_for_function("typeof window.deliverWindow==='function'")
        summary=page.evaluate(CHECK,{"cases":cases})
        browser.close()
        print(json.dumps(summary))


if __name__ == "__main__":
    main()
