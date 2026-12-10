"""Exercise the real Live UI with an injected camera reader and a deferred device voice."""
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


VOICE_FIXTURE = """
window.voiceRequests=[];window.sounded=[];window.releaseEvents=[];
window.addEventListener("rentak:decision", e=>window.releaseEvents.push(e.detail));
let pending;
const voice=Object.assign(new EventTarget(),{
  getVoices:()=>[{name:"Fixture",voiceURI:"fixture",lang:"en",localService:true}],
  speak(u){window.voiceRequests.push(u.text);pending=u;},cancel(){pending=null;}
});
window.finishVoice=()=>{if(pending){const u=pending;pending=null;u.onstart?.();window.sounded.push(u.text);u.onend?.();}};
Object.defineProperty(window,"speechSynthesis",{value:voice});
Object.defineProperty(window,"SpeechSynthesisUtterance",{value:class{constructor(text){this.text=text;}}});
"""

READER_FIXTURE = """
export async function prepareLiveReader({onStatus}) {
  onStatus("Preparing a test reader");
  return {prepareMs:1800,runtimeInfo:{threads:4,backend:"wasm"}};
}
export function createLiveReader(callbacks) {
  let index=0;
  window.testSmallImage=()=>callbacks.onDetailHold("p"+(index+1));
  window.testDraft=(text,id="p"+(index+1))=>{
    const words=text.split(" ").map(text=>({text,score:.95}));
    callbacks.onDraft({phraseId:id,words,hypotheses:[{visualLogScore:-1,words}],windowStart:0,start:0,end:1,text});
  };
  window.testEnd=id=>callbacks.onPhraseEnd({phraseId:id,reason:"pause",endedAt:performance.now()});
  window.testFinal=(text,alternate,details={})=>{
    const words=text.split(" ").map((w,i)=>({text:w,start:i*.4,end:i*.4+.12,score:.99}));
    const last=words.at(-1);
    const conflicts=alternate?[{raw:last.text,alternative:alternate,at:(last.start+last.end)/2}]:[];
    callbacks.onFinal({text,rawText:text,phraseId:"p"+(++index),words,start:0,end:1,
      coverage:1,endedAt:performance.now(),readyAt:performance.now(),latencyMs:0,
      finalReview:{checked:true,conflicts},...details});
  };
  window.testBlankFinal=signature=>{
    const personalMatch=callbacks.matchUntranscribed(signature);
    if(!personalMatch)return false;
    window.testFinal("",null,{signature,personalMatch,words:[]});
    return true;
  };
  return {async start(){callbacks.onStatus({state:"running"});},stop(){},dispose(){}};
}"""


class StaticSite(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def verify_input_geometry(page):
    # Thin stripes reveal detail lost when a full frame is first shrunk for tracking.
    errors = page.evaluate("""async () => {
      const {alignedVideoCrop,alignedCrop,grayPixels} = await import('./sentence-signal.js');
      function context(w,h) {
        const c=document.createElement('canvas'); c.width=w; c.height=h;
        return c.getContext('2d',{willReadFrequently:true});
      }
      const native=context(960,720), thumbnail=context(384,288), expected=context(88,88);
      native.fillStyle='black'; native.fillRect(0,0,960,720); native.fillStyle='white';
      for(let x=0;x<960;x+=4)native.fillRect(x,0,2,720);
      const points=[[120,70],[160,70],[140,90],[140,105]],ref=points.map(([x,y])=>[2*x,2*y]);
      const cropped=alignedVideoCrop(native.canvas,384,288,points,ref,context(88,88));
      expected.drawImage(native.canvas,295,207.5,110,110,0,0,88,88);
      const truth=grayPixels(expected.getImageData(0,0,88,88).data);
      thumbnail.drawImage(native.canvas,0,0,384,288);
      const old=alignedCrop({w:384,h:288,gray:grayPixels(thumbnail.getImageData(0,0,384,288).data)},points,ref);
      const mae=a=>a.reduce((n,x,i)=>n+Math.abs(x-truth[i]),0)/a.length;
      return {native:mae(cropped.pixels),thumbnail:mae(old),sourceWidth:cropped.sourceCropWidthPx};
    }""")
    assert errors["native"] < 1 and errors["thumbnail"] > 20 and errors["sourceWidth"] == 110, errors


def main():
    public = Path(__file__).resolve().parents[1] / "public"
    with ThreadingHTTPServer(("127.0.0.1", 0), partial(StaticSite, directory=str(public))) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with sync_playwright() as playwright:
                browser = playwright.chromium.launch()
                page = browser.new_page()
                page.add_init_script(VOICE_FIXTURE)
                page.route("**/live-vision.js", lambda route: route.fulfill(
                    content_type="text/javascript", body=READER_FIXTURE))
                page.goto(f"http://127.0.0.1:{server.server_port}/live.html")
                verify_input_geometry(page)
                page.get_by_text("Reader timing", exact=True).click()
                page.locator("#warm-reader").click()
                expect(page.locator("#warm-status")).to_contain_text("Reader prepared in 1.8 s")
                expect(page.locator("#reader-runtime")).to_have_text("WASM · 4 threads")
                expect(page.locator("#capture-state")).to_have_text("Camera off")
                page.locator("#predictive-enabled").select_option("manual")
                page.locator("#setup").click()
                page.locator("#voice-provider").select_option("device")
                page.locator("#enable").click()
                expect(page.locator("#voice-toggle")).to_have_attribute("aria-pressed", "true")
                page.locator("#settings .close").click()
                page.locator("#start").click()
                page.evaluate('testDraft("PRIVATE DRAFT")')
                expect(page.locator("#draft")).to_have_text("PRIVATE DRAFT")
                expect(page.locator("#aud-draft")).to_be_empty()
                page.evaluate('testFinal("CALL MUM","DAD")')
                expect(page.locator("#aud-final")).to_have_text("Waiting for captions.")
                page.locator("#history .rowactions button").first.click()
                page.get_by_role("button", name="Replace MUM with DAD").click()
                expect(page.locator("#revision")).to_have_value("CALL DAD")
                expect(page.locator("#aud-final")).to_have_text("Waiting for captions.")
                page.locator("#apply").click()
                expect(page.locator("#aud-final")).to_have_text("CALL DAD")
                assert not page.evaluate("voiceRequests.length")

                page.evaluate('testFinal("THANK YOU")')
                expect(page.locator("#aud-final")).to_have_text("CALL DAD")
                page.locator("#history .rowactions button").first.click()
                page.locator("#say-edit").click()
                page.wait_for_function("voiceRequests.length===1")
                page.evaluate("finishVoice()")
                expect(page.locator("#aud-final")).to_have_text("THANK YOU")
                assert page.evaluate("sounded") == ["THANK YOU"]

                page.locator("#predictive-enabled").select_option("final")
                page.evaluate('testFinal("I KNOW",null,{activeMotionSeconds:0.75,alternateTexts:["HELLO"]})')
                expect(page.locator("#review-latest")).to_be_visible()
                expect(page.locator("#caption-kind")).to_contain_text("Short reply")
                expect(page.locator("#aud-final")).to_have_text("THANK YOU")
                page.locator("#review-latest").click()
                page.get_by_role("button",name="Use “HELLO”").click()
                expect(page.locator("#revision")).to_have_value("HELLO")
                expect(page.locator("#aud-final")).to_have_text("THANK YOU")
                page.locator("#edit .close").click()
                page.evaluate('testFinal("DELAYED AUTOMATIC WORDS",null,{latencyMs:60000})')
                expect(page.locator("#caption-kind")).to_contain_text("Delayed reading")
                expect(page.locator("#aud-final")).to_have_text("THANK YOU")
                assert page.evaluate("voiceRequests.length") == 1
                page.locator("#predictive-enabled").select_option("predictive")
                page.evaluate('testSmallImage();testDraft("WE CAN SEE");testFinal("WE CAN SEE",null,{minSourceCropWidthPx:41})')
                expect(page.locator("#caption-kind")).to_contain_text("Small mouth image")
                expect(page.locator("#review-latest")).to_be_visible()
                expect(page.locator("#aud-final")).to_have_text("THANK YOU")
                assert page.evaluate("voiceRequests.length") == 1
                page.locator("#review-latest").click()
                expect(page.locator("#revision")).to_have_value("WE CAN SEE")
                page.locator("#edit .close").click()
                page.locator("#predictive-enabled").select_option("final")
                page.evaluate('testFinal("PENDING AUTOMATIC WORDS")')
                page.wait_for_function("voiceRequests.length===2")
                page.locator("#predictive-enabled").select_option("manual")
                page.evaluate("finishVoice()")
                expect(page.locator("#aud-final")).to_have_text("THANK YOU")
                assert page.evaluate("sounded") == ["THANK YOU"]
                assert page.evaluate("releaseEvents.filter(e=>e.kind==='manual-release').map(e=>e.decision)") == ["show","speak"]
                page.locator("#predictive-enabled").select_option("final")
                original_count = page.locator("#history .record").count()
                page.evaluate('testFinal("HELLO MY",null,{phraseId:"long",continues:true});testDraft("NAME","long")')
                expect(page.locator("#draft")).to_have_text("HELLO MY NAME")
                expect(page.locator("#history .record")).to_have_count(original_count)
                expect(page.locator("#aud-final")).to_have_text("THANK YOU")
                page.evaluate('testFinal("NAME IS",null,{phraseId:"long",start:2.9,end:4.5});testEnd("long")')
                expect(page.locator("#history .record")).to_have_count(original_count+1)
                expect(page.locator("#history .line").first).to_have_text("HELLO MY NAME IS")
                expect(page.locator("#aud-final")).to_have_text("HELLO MY NAME IS")
                page.wait_for_function("voiceRequests.length===3")
                assert page.evaluate("voiceRequests[2]") == "HELLO MY NAME IS"
                page.evaluate("finishVoice()")
                page.locator("#history .rowactions button").first.click()
                expect(page.locator("#revision")).to_have_value("HELLO MY NAME IS")
                page.locator("#revision").fill("Hello, my name is Jo.")
                page.locator("#apply").click()
                page.evaluate('testFinal("ABOUT MY",null,{phraseId:"interrupted",continues:true});testEnd("interrupted");testEnd("interrupted")')
                expect(page.locator("#history .record")).to_have_count(original_count+2)
                expect(page.locator("#history .line").first).to_have_text("ABOUT MY")
                expect(page.locator("#history .rowinfo").first).to_contain_text("Incomplete phrase")
                expect(page.locator("#aud-final")).to_have_text("Hello, my name is Jo.")
                assert page.evaluate("voiceRequests.length") == 3
                page.evaluate('testFinal("PLEASE CALL",null,{phraseId:"uncertain",continues:true,selectionReview:true});testFinal("MY FRIEND",null,{phraseId:"uncertain"});testEnd("uncertain")')
                expect(page.locator("#history .line").first).to_have_text("PLEASE CALL MY FRIEND")
                expect(page.locator("#aud-final")).to_have_text("Hello, my name is Jo.")
                assert page.evaluate("voiceRequests.length") == 3
                browser.close()
        finally:
            server.shutdown()
    print("PASS: private drafts, joined phrase history and audio, interrupted turns, correction, explicit release and cancellation.")


if __name__ == "__main__":
    main()
