"""Check the real Live start, mute and route controls with deterministic camera/voice devices."""
import runpy
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from browser_account import prepare_disposable_account
from qa_server import temporary_rentak_server


FIXTURE = runpy.run_path(str(Path(__file__).with_name("verify-manual.py")))
EXAMPLE_AUDIO = runpy.run_path(str(Path(__file__).with_name("verify-flows.py")))["example_audio"]
READER = FIXTURE["READER_FIXTURE"].replace(
    'callbacks.onStatus({state:"running"});',
    'if(window.rejectCamera)throw Error("Camera unavailable.");callbacks.onStatus({state:"running"});',
).replace("stop(){},dispose(){}", 'stop(){callbacks.onStatus({state:"idle"});},dispose(){}').replace(
    "window.testEnd=id=>{",
    """window.testTrackingGap=()=>callbacks.onStatus({state:"tracking"});
    window.loseTracking=id=>{
      callbacks.onDrop({kind:"tracking",phraseId:id,start:1,end:2,reason:"Tracking lost."});
      testEnd(id);
    };window.testEnd=id=>{""",
)
SPEAKER = FIXTURE["VOICE_FIXTURE"] + """
const voices=speechSynthesis.getVoices();
speechSynthesis.getVoices=()=>window.waitForVoices?[]:voices;
window.discoverVoice=()=>{window.waitForVoices=false;speechSynthesis.dispatchEvent(new Event("voiceschanged"));};
"""


def check(browser, origin):
    ctx = browser.new_context()
    prepare_disposable_account(ctx, origin)
    ctx.add_init_script(SPEAKER)
    ctx.route("**/live-vision.js", lambda route: route.fulfill(content_type="text/javascript", body=READER))
    page = ctx.new_page()
    page.goto(origin + "/live.html")
    start, toggle = page.locator("#start"), page.locator("#voice-toggle")
    expect(page.locator("#speech-mode-continuous")).to_be_checked()

    # The Start gesture enables the first local voice. No settings or preview needed.
    start.click()
    expect(toggle).to_have_attribute("aria-pressed", "true")
    expect(page.locator("#voice-provider")).to_have_value("device")
    page.evaluate('testFinal("Good morning everyone", "anyone", {selectionReview:true})')
    page.wait_for_function("()=>voiceRequests.length>0")
    page.evaluate("testTrackingGap()")
    page.evaluate("dispatchEvent(new Event('rentak:source-ended'))")
    expect(page.locator("#capture-state")).to_contain_text("Camera off")
    page.evaluate("finishVoice()")
    assert "good morning everyone" == page.evaluate("sounded.join(' ').toLowerCase()")
    expect(page.locator("#review-latest")).to_be_hidden()
    assert page.locator("#aud-final").inner_text().lower() == "good morning everyone"
    page.locator("#speech-mode-predictive").check()
    start.click()
    expect(toggle).to_have_attribute("aria-pressed", "true")
    page.evaluate('testFinal("Good evening everyone", "someone", {selectionReview:true})')
    expect(page.locator("#review-latest")).to_be_hidden()
    expect(page.locator("#aud-final")).to_have_text("Good evening everyone")
    page.wait_for_function("pendingVoice().toLowerCase()==='good evening everyone'")
    page.evaluate("finishVoice()")
    assert page.evaluate("sounded.map(s=>s.toLowerCase())") == ["good morning everyone", "good evening everyone"]
    page.locator("#stop").click()
    expect(toggle).to_have_attribute("aria-pressed", "false")
    page.locator("#speech-mode-continuous").check()
    start.click()
    expect(toggle).to_have_attribute("aria-pressed", "true")
    # A track loss after a usable segment releases the captured prefix exactly once.
    page.evaluate("""()=>{
      testFinal("We have arrived", null, {phraseId:"partial",continues:true});
      loseTracking("partial");
    }""")
    expect(page.locator("#aud-final")).to_have_text("We have arrived")
    page.wait_for_function("()=>voiceRequests.at(-1)?.toLowerCase()==='we have arrived'")
    page.evaluate("finishVoice()")
    assert page.evaluate("sounded.filter(s=>s.toLowerCase()==='we have arrived').length") == 1

    page.evaluate("""()=>{
      const moving={coverage:1,fps:25,ageMs:10,moving:true,motionFresh:true,captureWall:performance.now()};
      testDraft("Could you pass","family",{...moving,end:1});
      testDraft("Could you pass","family",{...moving,end:1.2});
    }""")
    page.wait_for_function("()=>voiceRequests.at(-1)==='Could you pass'")
    page.evaluate("finishVoice()")
    page.evaluate('testFinal("Could you pass that to Mum",null,{phraseId:"family"})')
    page.wait_for_function("()=>voiceRequests.at(-1)==='that to Mum'")
    page.evaluate("finishVoice()")
    assert page.evaluate("sounded.slice(-2)") == ["Could you pass", "that to Mum"]
    expect(page.locator("#aud-final")).to_have_text("Could you pass that to Mum")

    # A mute explicit in the previous session survives reopening Live.
    toggle.click()
    expect(toggle).to_have_attribute("aria-pressed", "false")
    page.reload()
    page.locator("#speech-mode-predictive").check()
    start.click()
    expect(page.locator("#capture-state")).to_contain_text("Reading live")
    expect(page.locator("#voice-provider")).to_have_value("captions")
    assert not page.evaluate("voiceRequests.length")

    # The explicitly chosen cloud provider must stay selected even without a ready clone.
    cloud = {"configured": True, "ready": False, "source":"clone", "confirmed":True, "revision":"test-voice"}
    paid = []
    def synthesize(route):
        paid.append(route.request.post_data_json["text"].lower())
        route.fulfill(body=EXAMPLE_AUDIO(), content_type="audio/wav")
    ctx.route("**/api/voice/status", lambda route: route.fulfill(json=cloud))
    ctx.route("**/api/voice/speak", synthesize)
    page.locator("#setup").click()
    page.locator("#voice-provider").select_option("cloud")
    page.locator("#settings .close").click()
    expect(page.locator("#live-voice-status")).to_contain_text("unavailable")
    expect(toggle).to_have_attribute("aria-pressed", "false")
    assert not paid
    cloud["ready"] = True
    page.reload()
    start.click()
    expect(toggle).to_have_attribute("aria-pressed", "true")
    expect(page.locator("#voice-provider")).to_have_value("cloud")
    with page.expect_response(lambda res: res.url.endswith("/api/voice/speak")):
        page.evaluate('testFinal("My cloud voice", null)')
    assert paid == ["my cloud voice"]
    assert not page.evaluate("voiceRequests.length")
    # Removing the selected clone can reveal an owner-configured server voice.
    # An existing Live preference must never send that conversation to the other voice.
    cloud.update(source="configured", ready=True, confirmed=False, revision=None)
    page.reload()
    start.click()
    expect(page.locator("#live-voice-status")).to_contain_text("unavailable")
    expect(toggle).to_have_attribute("aria-pressed", "false")
    page.evaluate('testFinal("Private after a voice change", null)')
    assert paid == ["my cloud voice"]
    ctx.close()

    # A fresh account starts without an installed voice list. Discovery may finish
    # after the Start gesture, or even after capture has already been cancelled.
    ctx = browser.new_context()
    prepare_disposable_account(ctx, origin)
    ctx.add_init_script(SPEAKER + "\nwindow.waitForVoices=true;")
    ctx.route("**/live-vision.js", lambda route: route.fulfill(content_type="text/javascript", body=READER))
    page = ctx.new_page()
    page.goto(origin + "/live.html")
    start, toggle = page.locator("#start"), page.locator("#voice-toggle")
    start.click()
    expect(page.locator("#live-voice-status")).to_contain_text("Waiting")
    page.evaluate('testFinal("Waiting for voice", null)')
    page.evaluate("discoverVoice()")
    expect(toggle).to_have_attribute("aria-pressed", "true")
    page.wait_for_function("()=>voiceRequests.length>0")
    page.evaluate("finishVoice()")
    assert page.evaluate("sounded.join(' ').toLowerCase()") == "waiting for voice"
    page.reload()
    start.click()
    expect(page.locator("#live-voice-status")).to_contain_text("Waiting")
    page.evaluate('testFinal("Keep this quiet", null)')
    toggle.click()
    page.evaluate("discoverVoice()")
    expect(toggle).to_have_attribute("aria-pressed", "false")
    toggle.click()
    expect(toggle).to_have_attribute("aria-pressed", "true")
    page.evaluate('testFinal("New turn only", null)')
    page.wait_for_function("()=>voiceRequests.length>0")
    page.evaluate("finishVoice()")
    assert page.evaluate("sounded.join(' ').toLowerCase()") == "new turn only"
    page.reload()
    start.click()
    expect(page.locator("#live-voice-status")).to_contain_text("Waiting")
    page.locator("#stop").click()
    page.evaluate("discoverVoice()")
    expect(toggle).to_have_attribute("aria-pressed", "false")
    page.reload()
    page.evaluate("window.rejectCamera=true")
    start.click()
    expect(page.locator("#capture-state")).to_contain_text("Stopped")
    page.evaluate("discoverVoice()")
    expect(toggle).to_have_attribute("aria-pressed", "false")
    ctx.close()


if __name__ == "__main__":
    with temporary_rentak_server() as app, sync_playwright() as pw:
        browser = pw.chromium.launch()
        try:
            check(browser, app)
        finally:
            browser.close()
    print("PASS: one-click automatic speech, cloud choice, replay drain, persistent mute, late voices and camera failure.")
