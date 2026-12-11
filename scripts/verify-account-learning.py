"""Check signed-in Live personalization with real sessions and isolated SQLite storage."""
import random
import runpy
import subprocess
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
FIXTURES = runpy.run_path(str(ROOT / "scripts/verify-manual.py"))
READER = FIXTURES["READER_FIXTURE"]
finish_voice = FIXTURES["finish_voice"]
SERVER = """
import {createRentakServer} from './server.mjs';
const app=createRentakServer({stateDir:process.argv[1]});
app.listen(0,'127.0.0.1',()=>console.log(app.address().port));
"""


def signature(label, trial):
    # Distinct movement per label, with small differences between separate trials.
    rng = random.Random(label)
    return {"version": 1, "span": 50 + trial, "strength": 240 + trial,
            "features": [rng.choice((-28, 28)) + trial for _ in range(288)]}


def api(page, path, account=None, body=None):
    return page.evaluate("""async ([path,account,body])=>{
        const headers={"Content-Type":"application/json"};
        if(account)headers["X-Rentak-Account"]=account;
        const r=await fetch('/api/account/'+path,{method:"POST",headers,body:JSON.stringify(body)});
        const data=await r.json();if(!r.ok)throw Error(path+" "+r.status+" "+data.error);
        return data.account;
    }""", [path, account, body])


def auth(page, name, register=False):
    return api(page, "register" if register else "login",
               body={"username": name, "password": "Temporary learning check"})["id"]


def enter_live(page, url, count):
    page.goto(url + "/live.html")
    expect(page.locator("#training-count")).to_have_text(count)
    page.locator("#speech-mode-predictive").check()
    page.locator("#start").click()


def read(page, sample, wording):
    page.evaluate('s=>window.testFinal("OTHER VISUAL WORDS", null, {signature:s, selectionReview:true})', sample)
    expect(page.locator("#caption")).to_have_text(wording)
    expect(page.locator("#aud-final")).to_have_text(wording)
    finish_voice(page, wording)

def check_blank_recovery(page, sample, wording):
    expect(page.locator("#voice-provider")).to_have_value("device")
    expect(page.locator("#voice-toggle")).to_have_attribute("aria-pressed", "true")
    rows = page.locator("#history .line")
    assert page.evaluate("s=>testBlank(s)", sample) is True
    expect(rows).to_have_text([wording])
    expect(page.locator("#caption")).to_have_text(wording)
    expect(page.locator("#review-latest")).to_be_hidden()
    expect(page.locator("#aud-final")).to_have_text(wording)
    finish_voice(page, wording)
    # A different movement must never be labelled as the one familiar word.
    assert not page.evaluate("s=>testBlank(s)", signature("new unrelated movement", 3))
    expect(rows).to_have_text([wording])
    page.locator("#history .rowactions").first.get_by_role("button", name="Correct or teach").click()
    page.locator("#apply").click()
    expect(page.locator("#aud-final")).to_have_text(wording)
    assert page.evaluate("voiceRequests") == [wording]
    assert page.evaluate("s=>testBlank(s)", sample) is True
    expect(rows).to_have_count(2)
    finish_voice(page, wording)
    page.locator("#learn-opt").uncheck()
    expect(rows).to_have_count(2)
    assert not page.evaluate("s=>testBlank(s)", sample)
    expect(rows).to_have_count(2)
    expect(page.locator("#aud-final")).to_have_text(wording)
    assert page.evaluate("voiceRequests") == [wording, wording]
    page.locator("#learn-opt").check()

    # Continuous mode speaks the actual matched phrase even if the decoder
    # emitted zero tokens. Disabling learning affects subsequent turns.
    page.locator("#speech-mode-continuous").check()
    assert page.evaluate("s=>testBlank(s)", sample)
    finish_voice(page, wording)
    expect(page.locator("#review-latest")).to_be_hidden()
    expect(page.locator("#aud-final")).to_have_text(wording)
    page.locator("#learn-opt").uncheck()
    expect(rows).to_have_count(3)
    assert not page.evaluate("s=>testBlank(s)", sample)
    assert page.evaluate("sounded") == [wording, wording, wording]
    page.locator("#learn-opt").check()


def exercise(url):
    with sync_playwright() as tool:
        browser = tool.chromium.launch()
        try:
            ctx = browser.new_context()
            ctx.add_init_script(FIXTURES["VOICE_FIXTURE"])
            ctx.route("**/live-vision.js", lambda route: route.fulfill(content_type="text/javascript", body=READER))
            page = ctx.new_page()
            page.goto(url + "/onboarding.html")
            owner = auth(page, "Reader A", register=True)
            steps = page.evaluate("import('/onboarding-plan.js').then(m=>m.ONBOARDING_STEPS)")
            total = len(steps)
            phrases = len({s["text"] for s in steps})
            all_examples = f"{total} examples · {phrases} phrases"
            one_removed = f"{total - 1} examples · {phrases} phrases"
            for step in steps:
                api(page, "calibration", owner, {"confirmed": True, "stepId": step["id"],
                    "signature": signature(step["text"], step["round"])})
            hello = "Hello"
            held = signature(hello, 3)
            water = signature("Water", 3)
            paragraph = next(s["text"] for s in steps if s["kind"] == "paragraph")

            api(page, "logout", owner)
            assert auth(page, "Reader A") == owner
            enter_live(page, url, all_examples)
            expect(page.locator("#learn-opt")).to_be_checked()
            check_blank_recovery(page, held, hello)
            enter_live(page, url, all_examples)
            read(page, held, hello)
            read(page, signature(paragraph, 3), paragraph)
            for word in ["Yes", "No", "Please", "Thanks"]:
                read(page, signature(word, 3), word)
            expect(page.locator("#aud-final")).to_have_text("Thanks")
            assert not page.evaluate("localStorage.getItem(rentakStorageKey('silent-speech.live.examples.v1'))")
            other = ctx.new_page()
            enter_live(other, url, all_examples)
            read(other, held, hello)
            page.locator("#learn-opt").uncheck()
            expect(other.locator("#learn-opt")).not_to_be_checked()
            expect(other.locator("#caption")).to_have_text(hello)
            read(other, held, "OTHER VISUAL WORDS")
            enter_live(page, url, all_examples)
            expect(page.locator("#learn-opt")).not_to_be_checked()
            assert not page.evaluate("s=>testBlank(s)", water)
            read(page, held, "OTHER VISUAL WORDS")
            other.close()

            api(page, "logout", owner)
            second = auth(page, "Reader B", register=True)
            api(page, "typing", second)
            enter_live(page, url, "0 examples · 0 phrases")
            page.locator("#learn-opt").check()
            assert not page.evaluate("s=>testBlank(s)", held)
            expect(page.locator("#history .line")).to_have_count(0)
            read(page, held, "OTHER VISUAL WORDS")
            api(page, "logout", second)
            assert auth(page, "Reader A") == owner
            enter_live(page, url, all_examples)
            expect(page.locator("#learn-opt")).not_to_be_checked()
            page.locator("#learn-opt").check()
            read(page, held, hello)
            other = ctx.new_page()
            enter_live(other, url, all_examples)
            read(other, held, hello)

            page.locator("#manage").click()
            page.locator("#stored li").filter(has=page.get_by_text(hello, exact=True)).first.get_by_text("Remove").click()
            for tab in (page, other):
                expect(tab.locator("#training-count")).to_have_text(one_removed)
                expect(tab.locator("#caption")).to_have_text(hello)
            page.locator("#examples .close").click()
            read(other, held, "OTHER VISUAL WORDS")
            read(page, signature("manual", 1), "OTHER VISUAL WORDS")
            page.locator("#history .rowactions").first.get_by_role("button", name="Correct or teach").click()
            page.locator("#revision").fill("My new wording")
            page.locator("#save-example").check()
            page.locator("#apply").click()
            expect(other.locator("#training-count")).to_have_text(f"{total} examples · {phrases+1} phrases")
            other.locator("#manage").click()
            other.locator("#stored li").filter(has_text="My new wording").get_by_text("Remove").click()
            expect(page.locator("#training-count")).to_have_text(one_removed)
            other.locator("#erase").click()
            other.locator("#erase").click()
            for tab in (page, other):
                expect(tab.locator("#training-count")).to_have_text("0 examples · 0 phrases")
            other.close()
            api(page, "logout", owner)
            auth(page, "Reader A")
            enter_live(page, url, "0 examples · 0 phrases")
            read(page, held, "OTHER VISUAL WORDS")
            ctx.close()
        finally:
            browser.close()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        proc = subprocess.Popen(["node", "--input-type=module", "-e", SERVER, directory],
                                cwd=ROOT, stdout=subprocess.PIPE, text=True)
        try:
            port = int(proc.stdout.readline())
            exercise(f"http://127.0.0.1:{port}")
            print("Signed-in Live passed: spoken blank matches and abstention, phrase and paragraph suggestions, optional correction, "
                  "persistent opt-out, account isolation, synchronized removal and sign-in after erasure.")
        finally:
            proc.terminate()
            proc.wait(timeout=10)
