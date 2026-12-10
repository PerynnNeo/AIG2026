"""Exercise optional personal-phrase setup with the real account store and matcher.

By default the camera adapter returns reproducible signatures. With --video,
Chrome's virtual camera replays the specified Y4M recording through the actual
tracker and capture pipeline. A prerecorded result is reported, not graded.
"""
import argparse
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from qa_server import temporary_rentak_server


CAPTURE = """
export function createOnboardingCapture(){
  let finishCapture, discard;
  return {
    async open(){},
    capture(){return new Promise((ok,fail)=>{finishCapture=ok;discard=fail;});},
    finish(){
      const take = Number(sessionStorage.getItem('qa-personal-take') || 0) + 1;
      sessionStorage.setItem('qa-personal-take',String(take));
      const direction = window.qaUnrelated ? -1 : 1;
      const features = Array.from({length:288},(_,i)=>direction*(i%2 ? 28 : -28)+take);
      finishCapture({signature:{version:1,span:40+take,strength:235+take,features}});
    },
    cancel(){discard?.(new DOMException('Cancelled','AbortError'));},
    close(){discard?.(new DOMException('Closed','AbortError'));}
  };
}
"""


def api(page, name):
    return page.evaluate("""async name => {
      const r=await fetch('/api/account/'+name);
      if(!r.ok)throw Error(name+' '+r.status);
      return await r.json();
    }""", name)


def sign_in(page, username, *, register=False):
    page.locator("#switch-register" if register else "#switch-login").click()
    page.locator("#username").fill(username)
    page.locator("#password").fill("temporary-phrase-check")
    page.locator("#auth-submit").click()
    page.locator("#intro, #complete").filter(visible=True).wait_for()
    if page.locator("#setup-roadmap").is_visible():
        page.locator("#dismiss-roadmap").click()


def open_personal(page, phrase=None):
    page.locator("#teach-personal:visible, #manage-personal:visible").click()
    if phrase is not None:
        page.locator("#personal-label").fill(phrase)
    page.locator("#personal-consent").check()
    page.locator("#begin-personal").click()
    expect(page.locator("#record")).to_be_enabled(timeout=60_000)


def record(page, seconds=0):
    page.locator("#record").click()
    if seconds:
        # Real frames must pass through the webcam adapter while capture runs.
        page.wait_for_timeout(int(seconds * 1000))
    page.locator("#finish-take").click()


def run(origin, browser, video):
    ctx = browser.new_context(permissions=["camera"] if video else [])
    if not video:
        ctx.route("**/onboarding-capture.js", lambda route: route.fulfill(
            content_type="text/javascript", body=CAPTURE))
    try:
        page = ctx.new_page()
        page.goto(origin + "/onboarding.html")
        sign_in(page, "Phrase Tester", register=True)
        phrase = "We really don't walk anymore" if video else "Please wait here"
        open_personal(page, phrase)
        record(page, 1.7 if video else 0)
        page.locator("#save").click()
        expect(page.locator("#record")).to_be_enabled()
        assert [row["text"] for row in api(page, "calibration")["samples"]] == [phrase]

        # Sign out mid-enrolment. Both the label and first saved take must resume.
        page.goto(origin + "/onboarding.html?manage=1")
        page.locator("#sign-out").click()
        sign_in(page, "Phrase Tester")
        open_personal(page)
        record(page, 1.8 if video else 0)
        page.locator("#save").click()
        expect(page.locator("#personal-intent")).to_be_visible()
        saved = api(page, "calibration")["samples"]
        assert len(saved) == 2
        assert {sample["text"] for sample in saved} == {phrase}
        assert saved[0]["signature"] != saved[1]["signature"]
        assert api(page, "session")["account"]["completedSteps"] == 0

        page.locator("#personal-intent").select_option("phrase")
        record(page, 1.7 if video else 0)
        result = page.locator("#personal-result")
        expect(result).to_be_visible()
        if video:
            print("Recorded-video third attempt:", result.inner_text())
        else:
            expect(result).to_contain_text(phrase)
            expect(result).to_contain_text("Recognised")
            page.locator("#personal-again").click()
            page.locator("#personal-intent").select_option("other")
            page.evaluate("window.qaUnrelated=true")
            record(page)
            expect(result).to_contain_text("No match")
        assert api(page, "calibration")["samples"] == saved, "A test take changed the training set"

        page.locator("#personal-live").click()
        expect(page).to_have_url(origin + "/live.html#captions-title")
        expect(page.locator("#training-count")).to_contain_text("2 examples")
        page.locator("#manage").click()
        expect(page.locator("#stored")).to_contain_text(phrase)
        page.goto(origin + "/onboarding.html?manage=1")
        page.locator("#sign-out").click()
        sign_in(page, "Another Tester", register=True)
        assert api(page, "calibration")["samples"] == []
    finally:
        ctx.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--video", type=Path, help="Play local Y4M speech footage through a virtual camera")
    parser.add_argument("--channel", help="Installed Chromium channel, e.g. chrome")
    args = parser.parse_args()
    flags = []
    if args.video:
        clip = args.video.resolve(strict=True)
        flags = ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
                 f"--use-file-for-fake-video-capture={clip}"]
    with temporary_rentak_server() as origin, sync_playwright() as automation:
        browser = automation.chromium.launch(channel=args.channel, args=flags)
        try:
            run(origin, browser, args.video)
            print("PASS: custom enrolment, resume, blind trial, unsaved test take, Live handoff and account isolation.")
        finally:
            browser.close()
