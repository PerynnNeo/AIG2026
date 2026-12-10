"""Check signed-in Live personalization with real sessions and isolated SQLite storage."""
import random
import runpy
import subprocess
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
READER = runpy.run_path(str(ROOT / "scripts/verify-manual.py"))["READER_FIXTURE"]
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
    page.locator("#predictive-enabled").select_option("manual")
    page.locator("#start").click()


def read(page, sample, wording):
    page.evaluate('s=>window.testFinal("OTHER VISUAL WORDS", null, {signature:s})', sample)
    expect(page.locator("#caption")).to_have_text(wording)


def exercise(url):
    with sync_playwright() as tool:
        browser = tool.chromium.launch()
        try:
            ctx = browser.new_context()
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
            assert not page.evaluate("s=>testBlankFinal(s)", signature("unseen", 3))
            assert page.evaluate("s=>testBlankFinal(s)", water)
            expect(page.locator("#caption")).to_have_text("Water")
            expect(page.locator("#aud-final")).to_have_text("Waiting for captions.")
            page.locator("#review-latest").click()
            expect(page.locator("#personal-choice")).to_contain_text("2 similar saved takes")
            expect(page.locator("#revision")).to_have_value("Water")
            page.locator("#edit .close").click()
            read(page, held, hello)
            read(page, signature(paragraph, 3), paragraph)
            for word in ["Yes", "No", "Please", "Thanks"]:
                read(page, signature(word, 3), word)
            expect(page.locator("#aud-final")).to_have_text("Waiting for captions.")
            assert not page.evaluate("localStorage.getItem(rentakStorageKey('silent-speech.live.examples.v1'))")
            other = ctx.new_page()
            enter_live(other, url, all_examples)
            read(other, held, hello)
            page.locator("#learn-opt").uncheck()
            expect(other.locator("#learn-opt")).not_to_be_checked()
            expect(other.locator("#caption")).to_have_text("OTHER VISUAL WORDS")
            enter_live(page, url, all_examples)
            expect(page.locator("#learn-opt")).not_to_be_checked()
            assert not page.evaluate("s=>testBlankFinal(s)", water)
            read(page, held, "OTHER VISUAL WORDS")
            other.close()

            api(page, "logout", owner)
            second = auth(page, "Reader B", register=True)
            api(page, "typing", second)
            enter_live(page, url, "0 examples · 0 phrases")
            page.locator("#learn-opt").check()
            assert not page.evaluate("s=>testBlankFinal(s)", water)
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
                expect(tab.locator("#caption")).to_have_text("OTHER VISUAL WORDS")
            page.locator("#examples .close").click()
            read(other, held, "OTHER VISUAL WORDS")
            read(page, signature("manual", 1), "OTHER VISUAL WORDS")
            page.locator("#review-latest").click()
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
            print("Signed-in Live passed: phrase and paragraph suggestions, private review, "
                  "persistent opt-out, account isolation, synchronized removal and sign-in after erasure.")
        finally:
            proc.terminate()
            proc.wait(timeout=10)
