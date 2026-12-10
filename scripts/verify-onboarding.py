"""Exercise the account and onboarding UI against a temporary real SQLite account store.

The capture double supplies deterministic movement signatures and failures. This
isolates submission, consent, retries, progress and routing from camera hardware.
"""
import argparse
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from qa_server import temporary_rentak_server


CAPTURE = """
export function createOnboardingCapture(){
  let resolveTake,rejectTake;
  return {
    async open(){
      if(window.denyCamera){window.denyCamera=false;throw Error('Camera permission was declined.');}
    },
    capture(){return new Promise((resolve,reject)=>{resolveTake=resolve;rejectTake=reject;});},
    finish(){
      if(window.badTake){window.badTake=false;rejectTake(Error('Too little mouth movement.'));return;}
      const n=Number(sessionStorage.getItem('fixture-sequence')||0)+1;
      sessionStorage.setItem('fixture-sequence',String(n));
      resolveTake({signature:{version:1,span:25+n,strength:180,features:Array(288).fill(n%40+10)},
        duration:1.8,fps:25,coverage:1});
    },
    cancel(){rejectTake?.(new DOMException('Cancelled','AbortError'));},
    close(){rejectTake?.(new DOMException('Closed','AbortError'));}
  };
}
"""


def saved(page):
    return page.evaluate("fetch('/api/account/calibration').then(r=>r.json()).then(s=>s.samples)")


def register(page, name):
    page.locator("#switch-register").click()
    page.locator("#username").fill(name)
    page.locator("#password").fill("temporary-setup-check")
    page.locator("#auth-submit").click()
    expect(page.locator("#intro")).to_be_visible()


def start(page):
    expect(page.locator("#begin-readings")).to_be_disabled()
    page.locator("#consent").check()
    page.locator("#begin-readings").click()


def record(page):
    page.locator("#record").click()
    page.locator("#finish-take").click()


def screenshot(page, directory, name):
    if directory:
        directory.mkdir(parents=True, exist_ok=True)
        page.screenshot(path=directory / name, full_page=True)


def exercise(origin, shots):
    with sync_playwright() as automation:
        browser = automation.chromium.launch()
        try:
            ctx = browser.new_context(viewport={"width": 1220, "height": 850})
            ctx.route("**/onboarding-capture.js", lambda route: route.fulfill(
                content_type="text/javascript", body=CAPTURE))
            page = ctx.new_page()
            page.goto(origin + "/live.html")
            expect(page.locator("#auth")).to_be_visible()
            assert "/onboarding.html" in page.url
            screenshot(page, shots, "desktop-account.png")
            register(page, "Reading Test")
            page.goto(origin + "/sentence.html")
            expect(page.locator("#intro")).to_be_visible()
            assert "/onboarding.html" in page.url
            # Generic setup should return to Live after confirmation.
            page.goto(origin + "/onboarding.html")
            page.evaluate("window.denyCamera=true")
            start(page)
            expect(page.locator("#camera-message")).to_contain_text("declined")
            expect(page.locator("#record")).to_be_disabled()
            page.locator("#open-camera").click()
            page.evaluate("window.badTake=true")
            record(page)
            expect(page.locator("#take-status")).to_contain_text("Too little")
            assert not saved(page)
            record(page)
            expect(page.locator("#save")).to_be_visible()
            assert not saved(page), "An unconfirmed reading was saved"
            page.locator("#retry").click()
            page.locator("#record").click()
            page.locator("#cancel-take").click()
            assert not saved(page), "A cancelled take was saved"
            for i in range(18):
                if i == 1:
                    page.locator("#pause").click()
                    expect(page.locator("#intro-description")).to_contain_text("1 of 18")
                    page.locator("#sign-out").click()
                    expect(page.locator("#auth")).to_be_visible()
                    page.locator("#username").fill("Reading Test")
                    page.locator("#password").fill("temporary-setup-check")
                    page.locator("#auth-submit").click()
                    expect(page.locator("#intro-description")).to_contain_text("1 of 18")
                    start(page)
                if i < 12:
                    expect(page.locator("#reading-text")).to_be_visible()
                    if i % 6 < 2:
                        expect(page.locator("#short-prompt-label")).to_have_text("Silently mouth this word")
                        expect(page.locator("#reading-text")).to_have_text(("Hello", "Water")[i % 6])
                    else:
                        expect(page.locator("#short-prompt-label")).to_have_text("Silently mouth this phrase")
                else:
                    expect(page.locator("#paragraph")).to_be_visible()
                    assert page.locator("#paragraph span").count() == 3
                    assert page.locator("#paragraph span[aria-current=step]").count() == 1
                    expect(page.locator("#round-label")).to_contain_text(
                        f"Round {1+(i-12)//3} of 2 · Sentence {1+(i-12)%3} of 3")
                    if i == 13:
                        screenshot(page, shots, "desktop-paragraph.png")
                record(page)
                if i == 0:
                    page.route("**/api/account/calibration", lambda route:route.fulfill(
                        status=503,content_type="application/json",body='{"error":"Temporary save failure"}'), times=1)
                    page.locator("#save").click()
                    expect(page.locator("#network-message")).to_contain_text("Temporary save failure")
                    expect(page.locator("#save")).to_be_enabled()
                    assert not saved(page), "A failed save advanced progress"
                page.locator("#save").click()
                if i < 17:
                    expect(page.locator("#reading-count")).to_have_text(f"{i+1} of 18")
            expect(page.locator("#complete")).to_be_visible()
            expect(page.locator("#enter-app")).to_have_attribute("href", "/voice-setup.html?next=%2Flive.html")
            examples = saved(page)
            assert len(examples) == 18
            assert len({s["id"] for s in examples}) == 18
            labels = {s["text"] for s in examples}
            assert len(labels) == 9
            assert all(sum(s["text"] == label for s in examples) == 2 for label in labels)
            page.locator("#enter-app").click()
            expect(page.get_by_role("heading", name="Choose your voice")).to_be_visible()
            page.locator("#use-default").click()
            expect(page.locator("#start")).to_be_visible()
            expect(page.locator("#voice-provider")).to_have_value("device")
            page.goto(origin + "/onboarding.html?manage=1")
            page.locator("#reset-readings").click()
            page.locator("#keep-readings").click()
            assert len(saved(page)) == 18
            page.locator("#reset-readings").click()
            page.locator("#remove-readings").click()
            expect(page.locator("#summary-count")).to_contain_text("0 of 18")
            assert not saved(page)
            ctx.close()

            mobile = browser.new_context(viewport={"width": 375, "height": 812}, is_mobile=True)
            small = mobile.new_page()
            small.goto(origin + "/onboarding.html?next=https://example.org")
            expect(small.locator("#auth")).to_be_visible()
            assert small.evaluate("document.documentElement.scrollWidth <= innerWidth")
            screenshot(small, shots, "mobile-account.png")
            register(small, "Typing Test")
            small.locator("#use-typing").click()
            expect(small.locator("#enter-app")).to_have_attribute("href", "/voice-setup.html?next=%2Flive.html%23type")
            assert not saved(small)
            small.locator("#enter-app").click()
            expect(small.get_by_role("heading", name="Choose your voice")).to_be_visible()
            assert small.evaluate("document.documentElement.scrollWidth <= innerWidth")
            small.locator("#use-default").click()
            expect(small).to_have_url(origin + "/live.html#type")
            small.goto(origin + "/onboarding.html?manage=1")
            small.locator("#manage-calibrate").click()
            expect(small.locator("#begin-readings")).to_be_disabled()
            assert small.evaluate("document.documentElement.scrollWidth <= innerWidth")
            screenshot(small, shots, "mobile-setup.png")
            mobile.close()
        finally:
            browser.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--screenshots", type=Path, help="Optional directory for UI screenshots")
    args = parser.parse_args()
    with temporary_rentak_server() as origin:
        exercise(origin, args.screenshots)
    print("PASS: account gate, consent, camera failure, retry, cancel, resume, all 18 confirmed readings, "
          "paragraph highlighting, typed entry, mobile layout and sample removal.")


if __name__ == "__main__":
    main()
