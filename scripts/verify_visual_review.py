"""Check Predictive speech, room captions and corrections with cached visual scores and a simulated voice."""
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
  const report={clips:0,empty:0,automaticallySpoken:0,alternateReadings:0,captionCorrections:0,spokenCorrections:0};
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
    await Promise.resolve(); // The simulated voice has reported its playback start.
    const require=(yes,msg)=>{if(!yes)throw Error('Clip '+clip.id+' '+msg);};
    if(!displayed.text.trim()){
      require(queuedAudio.length===beforeAudio && el('aud-final').textContent===beforeRoom,'empty reading released');
      report.empty++;
    }else{
      require(el('review-latest').hidden && !el('edit').open,'finished reading required approval');
      require(el('caption').textContent===displayed.text,'speaker caption mismatch');
      require(normal(el('aud-final').textContent)===normal(displayed.text),'room caption mismatch');
      require(queuedAudio.length===beforeAudio+1 && normal(queuedAudio.at(-1))===normal(displayed.text),
        'finished reading did not reach the voice once');
      report.automaticallySpoken++;
    }
    if(result.reviewCandidate && result.rawText!==displayed.text){
      report.alternateReadings++;
      const edit=Array.from(el('history').firstElementChild.querySelectorAll('button'))
        .find(button=>button.textContent==='Correct or teach');
      require(edit,'shared caption cannot be corrected');edit.click();
      require(el('edit').open && el('revision').value===displayed.text,'editor lost shared wording');
      require(el('raw-words').textContent===result.rawText,'original reading lost');
      const button=Array.from(el('alternative-actions').querySelectorAll('button'))
        .find(button=>button.textContent==='Use “'+result.rawText+'”');
      require(button,'original wording unavailable');button.click();
      require(el('revision').value===result.rawText,'original wording not restored in editor');
      require(el('aud-final').textContent===displayed.text && queuedAudio.length===beforeAudio+1,
        'unfinished edit escaped the editor');
      if(report.alternateReadings%2){
        el('apply').click();
        require(!el('edit').open && el('aud-final').textContent===result.rawText,'caption correction failed');
        require(queuedAudio.length===beforeAudio+1,'caption-only correction spoke');
        report.captionCorrections++;
      }else{
        const prefix=normal(displayed.text).startsWith('actually')?'Sorry,':'Actually,';
        const corrected=prefix+' '+result.rawText;
        el('revision').value=corrected;
        el('say-edit').click();
        await Promise.resolve();
        require(!el('edit').open && el('aud-final').textContent===corrected,'spoken correction caption mismatch');
        require(queuedAudio.length===beforeAudio+2 && normal(queuedAudio.at(-1))===normal(corrected),
          'explicit correction did not reach the voice once');
        report.spokenCorrections++;
      }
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
