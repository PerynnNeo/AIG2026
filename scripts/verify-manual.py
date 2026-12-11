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
window.pendingVoice=()=>pending?.text||"";
Object.defineProperty(window,"speechSynthesis",{value:voice});
Object.defineProperty(window,"SpeechSynthesisUtterance",{value:class{constructor(text){this.text=text;}}});
"""

READER_FIXTURE = """
export async function prepareLiveReader({onStatus}) {
  onStatus("Preparing a test reader");
  return {prepareMs:1800,runtimeInfo:{threads:4,backend:"wasm"}};
}
export function createLiveReader(callbacks) {
  let index=0,active=null;
  window.testBegin=id=>{
    if(active!==id)callbacks.onPhraseStart?.({phraseId:id,onsetWall:performance.now()});
    active=id;
  };
  window.testSmallImage=()=>callbacks.onDetailHold("p"+(index+1));
  window.testDraft=(text,id="p"+(index+1),details={})=>{
    testBegin(id);
    const words=text.split(" ").map(text=>({text,score:.95}));
    callbacks.onDraft({phraseId:id,words,hypotheses:[{visualLogScore:-1,words}],windowStart:0,start:0,end:1,text,...details});
  };
  window.testEnd=id=>{
    if(active===id)active=null;
    callbacks.onPhraseEnd({phraseId:id,reason:"pause",endedAt:performance.now()});
  };
  window.testBlank=signature=>{
    const id="p"+(++index),now=performance.now();
    testBegin(id);
    const used=callbacks.onBlankReading({phraseId:id,segmentId:id+"-0",signature,text:"",rawText:"",words:[],
      start:0,end:1,onsetWall:now-1000,endedAt:now,readyAt:now,inferenceMs:20,coverage:1,fps:25,
      continues:false,reason:"pause",timing:{},minSourceCropWidthPx:100});
    if(!used)callbacks.onDrop({kind:"empty",phraseId:id,start:0,end:1,reason:"No visual words."});
    testEnd(id);
    return used;
  };
  window.testFinal=(text,alternate,details={})=>{
    const id=details.phraseId||"p"+(index+1);++index;
    testBegin(id);
    const words=text.split(" ").map((w,i)=>({text:w,start:i*.4,end:i*.4+.12,score:.99}));
    const last=words.at(-1);
    const conflicts=alternate?[{raw:last.text,alternative:alternate,at:(last.start+last.end)/2}]:[];
    callbacks.onFinal({text,rawText:text,phraseId:id,words,start:0,end:1,
      coverage:1,endedAt:performance.now(),readyAt:performance.now(),latencyMs:0,
      finalReview:{checked:true,conflicts},...details});
    if(!details.continues)testEnd(id);
  };
  return {async start(){callbacks.onStatus({state:"running"});},hasActivePhrase:()=>active!==null,stop(){},dispose(){}};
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


def finish_voice(page, text):
    page.wait_for_function("text=>pendingVoice().toLowerCase()===text.toLowerCase()", arg=text, timeout=5000)
    page.evaluate("finishVoice()")


def verify_word_repair(page):
    rows = page.locator("#history .line")
    initial_rows = rows.count()
    sounded_count = page.evaluate("sounded.length")
    page.locator("#speech-mode-predictive").check()
    # Make two stable visual readings of the prefix. A synthesized utterance
    # does not count as heard until the fake device fires its playback event.
    prefix = "could you pass that to"
    page.evaluate("""prefix=>{
        const quality={moving:true,coverage:1,fps:25,ageMs:0};
        testDraft(prefix,"name-turn",{...quality,end:.8});
        testDraft(prefix,"name-turn",{...quality,end:1.12});
    }""", prefix)
    page.wait_for_function("text=>voiceRequests.at(-1)===text", arg=prefix)
    page.evaluate("finishVoice()")
    expect(page.locator("#aud-final")).to_have_text(prefix)
    page.evaluate('testFinal("Could you pass that to Dad?", "Mum", {phraseId:"name-turn"})')
    expect(rows.first).to_have_text("Could you pass that to Dad?")
    expect(page.locator("#aud-final")).to_have_text("Could you pass that to Dad?")
    expect(rows).to_have_count(initial_rows+1)
    page.locator("#repair-latest").click()
    page.locator('#repair-words [data-index="5"]').click()
    page.locator("#repair-input").fill("Mum")
    corrected = "Could you pass that to Mum?"
    expect(page.locator("#repair-preview")).to_have_text(corrected)
    expect(page.locator("#aud-final")).to_have_text("Could you pass that to Dad?")
    expect(rows.first).to_have_text("Could you pass that to Dad?")
    assert page.evaluate("n=>sounded.slice(n)", sounded_count) == [prefix]
    page.locator("#repair-speak").click()
    page.wait_for_function("()=>/^mum[?.!]?$/i.test(voiceRequests.at(-1))")
    page.evaluate("finishVoice()")
    expect(rows.first).to_have_text(corrected)
    expect(rows).to_have_count(initial_rows+1)
    expect(page.locator("#aud-final")).to_have_text(corrected)
    heard = page.evaluate("n=>sounded.slice(n)", sounded_count)
    assert [word.casefold().rstrip("?.!") for word in heard] == [prefix, "mum"], heard

    # A replacement take is private through its draft and final, even while
    # automatic speech is enabled. Only an explicit release changes the turn.
    page.evaluate('testFinal("Bring the mug.", "jug", {phraseId:"bring-turn",selectionReview:true})')
    finish_voice(page, "Bring the mug.")
    page.locator("#repair-latest").click()
    page.locator('#repair-words [data-index="2"]').click()
    requests = page.evaluate("voiceRequests.length")
    page.locator("#repair-mouth").click()
    page.evaluate('testDraft("jug","replacement-word")')
    expect(page.locator("#aud-final")).to_have_text("Bring the mug.")
    page.evaluate('testFinal("jug",null,{phraseId:"replacement-word"})')
    expect(page.locator("#repair-input")).to_have_value("jug")
    expect(page.locator("#repair-preview")).to_have_text("Bring the jug.")
    expect(rows).to_have_count(initial_rows+2)
    expect(rows.first).to_have_text("Bring the mug.")
    assert page.evaluate("voiceRequests.length") == requests
    page.locator("#repair-show").click()
    expect(rows.first).to_have_text("Bring the jug.")
    expect(page.locator("#aud-final")).to_have_text("Bring the jug.")
    assert page.evaluate("voiceRequests.length") == requests

    # Cancel after the mouth movement starts. Its late result must never
    # become a second history row or escape as a standalone spoken word.
    page.locator("#repair-latest").click()
    page.locator('#repair-words [data-index="2"]').click()
    page.locator("#repair-mouth").click()
    page.evaluate('testDraft("cup","cancelled-attempt")')
    page.locator("#repair-stop").click()
    page.evaluate('testFinal("cup",null,{phraseId:"cancelled-attempt"})')
    expect(rows).to_have_count(initial_rows+2)
    expect(page.locator("#aud-final")).to_have_text("Bring the jug.")
    assert page.evaluate("voiceRequests.length") == requests
    page.locator("#repair-close").click()
    page.evaluate('testFinal("A fresh sentence")')
    expect(rows.first).to_have_text("A fresh sentence")
    expect(rows).to_have_count(initial_rows+3)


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
                page.locator("#speech-mode-predictive").check()
                page.locator("#setup").click()
                page.locator("#voice-provider").select_option("device")
                page.locator("#enable").click()
                expect(page.locator("#voice-toggle")).to_have_attribute("aria-pressed", "true")
                page.locator("#settings .close").click()
                page.locator("#start").click()
                page.evaluate('testDraft("PRIVATE DRAFT")')
                expect(page.locator("#draft")).to_have_text("PRIVATE DRAFT")
                expect(page.locator("#aud-draft")).to_be_empty()
                assert not page.evaluate("voiceRequests.length")
                audience = page.locator("#aud-final")
                edit_latest = page.locator("#history .rowactions").first.get_by_role("button", name="Correct or teach")

                page.evaluate('testFinal("CALL MUM","DAD")')
                expect(audience).to_have_text("CALL MUM")
                finish_voice(page, "CALL MUM")
                edit_latest.click()
                page.get_by_role("button", name="Replace MUM with DAD").click()
                expect(page.locator("#revision")).to_have_value("CALL DAD")
                expect(audience).to_have_text("CALL MUM")
                page.locator("#apply").click()
                expect(audience).to_have_text("CALL DAD")
                assert page.evaluate("sounded") == ["CALL MUM"]
                assert page.evaluate("voiceRequests.length") == 1
                assert page.evaluate("releaseEvents.filter(e=>e.kind==='manual-release').at(-1).decision") == "show"

                page.evaluate('testFinal("THANK YOU",null,{selectionReview:true})')
                expect(audience).to_have_text("THANK YOU")
                expect(page.locator("#review-latest")).to_be_hidden()
                finish_voice(page, "THANK YOU")

                page.evaluate('testFinal("I KNOW",null,{activeMotionSeconds:0.75,alternateTexts:["HELLO"]})')
                expect(audience).to_have_text("I KNOW")
                finish_voice(page, "I KNOW")
                edit_latest.click()
                page.get_by_role("button", name="Use “HELLO”").click()
                expect(page.locator("#revision")).to_have_value("HELLO")
                page.locator("#edit .close").click()
                expect(audience).to_have_text("I KNOW")

                page.evaluate('testFinal("DELAYED AUTOMATIC WORDS",null,{latencyMs:60000})')
                expect(audience).to_have_text("DELAYED AUTOMATIC WORDS")
                finish_voice(page, "DELAYED AUTOMATIC WORDS")
                page.evaluate('testSmallImage();testDraft("WE CAN SEE");testFinal("WE CAN SEE",null,{minSourceCropWidthPx:41})')
                expect(audience).to_have_text("WE CAN SEE")
                finish_voice(page, "WE CAN SEE")
                edit_latest.click()
                expect(page.locator("#revision")).to_have_value("WE CAN SEE")
                page.locator("#edit .close").click()

                page.evaluate('testFinal("PENDING AUTOMATIC WORDS")')
                page.wait_for_function("pendingVoice()==='PENDING AUTOMATIC WORDS'")
                page.locator("#voice-toggle").click()
                page.evaluate("finishVoice()")
                expect(audience).to_have_text("PENDING AUTOMATIC WORDS")
                assert page.evaluate("sounded") == ["CALL MUM", "THANK YOU", "I KNOW", "DELAYED AUTOMATIC WORDS", "WE CAN SEE"]
                requests = page.evaluate("voiceRequests.length")
                page.evaluate('testFinal("MUTED FINAL","OTHER")')
                expect(audience).to_have_text("MUTED FINAL")
                page.locator("#typed-reply > summary").click()
                page.locator("#typed-words").fill("An unsent typed reply")
                expect(audience).to_have_text("MUTED FINAL")
                assert page.evaluate("voiceRequests.length") == requests
                page.locator("#voice-toggle").click()

                original_count = page.locator("#history .record").count()
                page.evaluate('testFinal("HELLO MY",null,{phraseId:"long",continues:true,selectionReview:true});testDraft("NAME","long")')
                expect(page.locator("#draft")).to_have_text("HELLO MY NAME")
                expect(page.locator("#history .record")).to_have_count(original_count)
                finish_voice(page, "HELLO MY")
                page.evaluate('testFinal("NAME IS",null,{phraseId:"long",start:2.9,end:4.5});testEnd("long")')
                expect(page.locator("#history .record")).to_have_count(original_count+1)
                expect(page.locator("#history .line").first).to_have_text("HELLO MY NAME IS")
                expect(audience).to_have_text("HELLO MY NAME IS")
                finish_voice(page, "NAME IS")
                assert page.evaluate("sounded.slice(-2)") == ["HELLO MY", "NAME IS"]
                edit_latest.click()
                expect(page.locator("#revision")).to_have_value("HELLO MY NAME IS")
                page.locator("#revision").fill("Hello, my name is Jo.")
                page.locator("#apply").click()
                expect(audience).to_have_text("Hello, my name is Jo.")

                page.evaluate('testFinal("ABOUT MY",null,{phraseId:"interrupted",continues:true});testEnd("interrupted");testEnd("interrupted")')
                expect(page.locator("#history .record")).to_have_count(original_count+2)
                expect(page.locator("#history .line").first).to_have_text("ABOUT MY")
                expect(audience).to_have_text("ABOUT MY")
                finish_voice(page, "ABOUT MY")
                assert page.evaluate("voiceRequests.filter(t=>t==='ABOUT MY').length") == 1

                page.evaluate('testFinal("PLEASE CALL",null,{phraseId:"uncertain",continues:true,selectionReview:true});testFinal("MY FRIEND",null,{phraseId:"uncertain"});testEnd("uncertain")')
                expect(page.locator("#history .line").first).to_have_text("PLEASE CALL MY FRIEND")
                expect(audience).to_have_text("PLEASE CALL MY FRIEND")
                finish_voice(page, "PLEASE CALL")
                finish_voice(page, "MY FRIEND")
                assert page.evaluate("sounded.slice(-2)") == ["PLEASE CALL", "MY FRIEND"]

                # The preferred final candidate corrects a prefix the listener already heard.
                prefix = "could you pass that to"
                page.evaluate("""prefix=>{
                  const evidence={moving:true,coverage:1,fps:25,ageMs:0};
                  testDraft(prefix,"changed-final",{...evidence,end:.8});
                  testDraft(prefix,"changed-final",{...evidence,end:1.12});
                }""", prefix)
                finish_voice(page, prefix)
                page.evaluate("""()=>{
                  const text="Could you pass this to Mum?";
                  const words=text.split(" ").map((text,i)=>({text,start:i*.12,end:(i+1)*.12,score:.99}));
                  testFinal("Could you pass that to Dad?",null,{phraseId:"changed-final",reviewCandidate:{text,words}});
                  testEnd("changed-final");
                }""")
                expect(audience).to_have_text("Could you pass this to Mum?")
                finish_voice(page, "Correction, this to Mum?")
                assert page.evaluate("sounded.slice(-2).map(s=>s.toLowerCase())") == [prefix, "correction, this to mum?"]
                verify_word_repair(page)
                finish_voice(page, "A fresh sentence")
                edit_latest.click()
                page.locator("#revision").fill("A fresh start")
                page.locator("#say-edit").click()
                finish_voice(page, "start")
                expect(audience).to_have_text("A fresh start")
                assert page.evaluate("releaseEvents.filter(e=>e.kind==='manual-release').at(-1).decision") == "speak"
                browser.close()
        finally:
            server.shutdown()
    print("PASS: Predictive automatic speech and captions, spoken corrections, joined phrases, mute, private typing and word repair.")


if __name__ == "__main__":
    main()
