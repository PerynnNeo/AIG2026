"""Exercise the account and onboarding UI against a temporary real SQLite account store.

The capture double supplies deterministic movement signatures and failures. This
isolates submission, consent, retries, progress and routing from camera hardware.
"""
import argparse
from pathlib import Path
from urllib.parse import quote

from playwright.sync_api import expect, sync_playwright
from qa_server import temporary_rentak_server


CAPTURE = """
export function createOnboardingCapture({onTracking}){
  let resolveTake,rejectTake;
  return {
    async open(){
      if(window.denyCamera){window.denyCamera=false;throw Error('Camera permission was declined.');}
      window.simulateTracking=onTracking;
    },
    capture(){return new Promise((resolve,reject)=>{resolveTake=resolve;rejectTake=reject;});},
    finish(){
      if(window.badTake){window.badTake=false;rejectTake(Error('Too little mouth movement.'));return;}
      const n=Number(sessionStorage.getItem('fixture-sequence')||0)+1;
      sessionStorage.setItem('fixture-sequence',String(n));
      resolveTake({
        signature:{version:1,span:25+n,strength:180,features:Array(288).fill(n%40+10)},
        duration:1.8,fps:25,coverage:1});
    },
    cancel(){rejectTake?.(new DOMException('Cancelled','AbortError'));},
    close(){rejectTake?.(new DOMException('Closed','AbortError'));}
  };
}
"""


def saved(page):
    return page.evaluate("fetch('/api/account/calibration').then(r=>r.json()).then(s=>s.samples)")


def register(page, name, phrase_count):
    page.locator("#switch-register").click()
    page.locator("#username").fill(name)
    page.locator("#password").fill("temporary-setup-check")
    page.locator("#auth-submit").click()
    expect(page.locator("#intro")).to_be_visible()
    expect(page.locator("#setup-roadmap")).to_be_visible()
    expect(page.locator("#roadmap-phrases")).to_contain_text(f"0 of {phrase_count}")
    page.locator("#dismiss-roadmap").click()
    expect(page.locator("#setup-roadmap")).to_be_hidden()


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


VIEWPORTS = [(390, 844), (440, 780), (844, 390), (768, 1024), (1366, 768), (1280, 640)]


def check_intro_layout(page, shots):
    for width, height in VIEWPORTS:
        page.set_viewport_size({"width": width, "height": height})
        page.evaluate("window.scrollTo(0, 0)")
        action = page.locator("#begin-readings").bounding_box()
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        assert action and action["y"] + action["height"] <= height, (width, height, action)
        screenshot(page, shots, f"intro-{width}.png")


def illustrate_camera(page):
    # The capture fixture does not open a webcam. Label visual review images accordingly.
    portrait = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 320">
      <rect width="320" height="320" fill="#dce6ed"/>
      <ellipse cx="160" cy="321" rx="107" ry="95" fill="#6e8fae"/>
      <rect x="141" y="195" width="38" height="56" rx="14" fill="#b08a78"/>
      <ellipse cx="160" cy="145" rx="55" ry="75" fill="#c29e88"/>
      <path d="M107 147Q88 53 159 56Q231 57 214 140Q201 103 179 90Q153 110 116 115Z" fill="#394858"/>
      <g fill="#38414b"><circle cx="138" cy="144" r="3"/><circle cx="182" cy="144" r="3"/></g>
      <path d="M146 181Q160 189 174 181" fill="none" stroke="#89645a" stroke-width="3"/>
      <text x="160" y="277" fill="#fff" font-family="sans-serif" font-size="15" text-anchor="middle">Simulated camera</text>
      </svg>"""
    page.locator("#camera").evaluate("(video, url) => { video.poster = url }",
                                     "data:image/svg+xml," + quote(portrait))


def check_practice_layout(page, shots=None, action_id="record"):
    for width, height in VIEWPORTS:
        page.set_viewport_size({"width": width, "height": height})
        page.evaluate("window.scrollTo(0, 0)")
        orb = page.locator(".orb").bounding_box()
        prompt = page.locator("#reading-text").bounding_box()
        action = page.locator("#" + action_id).bounding_box()
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        if width >= 1200:
            minimum_width = 330 if height >= 720 else 285
            assert orb["width"] >= minimum_width, (width, height, orb)
        elif width <= 440:
            assert 180 <= orb["width"] <= 220, (width, height, orb)
        assert abs(orb["width"] - orb["height"]) < 1
        if height <= 500:
            assert orb["x"] + orb["width"] <= prompt["x"]
        else:
            assert orb["y"] + orb["height"] <= prompt["y"]
            assert abs(orb["x"] + orb["width"]/2 - width/2) < 12
        assert prompt["y"] < action["y"]
        assert action["y"] + action["height"] <= height
        screenshot(page, shots, f"practice-{width}.png")


def exercise(origin, shots):
    with sync_playwright() as automation:
        browser = automation.chromium.launch()
        try:
            ctx = browser.new_context(viewport={"width": 1220, "height": 850})
            ctx.route("**/onboarding-capture.js", lambda route: route.fulfill(
                content_type="text/javascript", body=CAPTURE))
            ctx.add_init_script("""
                window.playedNotes = [];
                const startNote = OscillatorNode.prototype.start;
                OscillatorNode.prototype.start = function (...args) {
                    window.playedNotes.push(this.frequency.value);
                    return startNote.apply(this, args);
                };
            """)
            page = ctx.new_page()
            page.goto(origin + "/live.html")
            expect(page.locator("#welcome")).to_be_visible()
            assert "/onboarding.html" in page.url
            screenshot(page, shots, "desktop-account.png")
            steps = page.evaluate("import('/onboarding-plan.js').then(m => m.ONBOARDING_STEPS)")
            total = len(steps)
            paragraph_steps = [s for s in steps if s["kind"] == "paragraph"]
            mute_step = paragraph_steps[1]
            longest_step = max(steps, key=lambda s: len(s["text"]))
            for word in ["Hello", "Water", "Yes", "No", "Please", "Thanks"]:
                assert sorted(s["round"] for s in steps if s["text"] == word) == [1, 2], word
            register(page, "Reading Test", sum(s["kind"] == "phrase" and s.get("block") != "final" for s in steps))
            page.goto(origin + "/sentence.html")
            expect(page.locator("#intro")).to_be_visible()
            assert "/onboarding.html" in page.url
            # Generic setup should return to Live after confirmation.
            page.goto(origin + "/onboarding.html")
            expect(page.locator("#intro")).to_be_visible()
            expect(page.locator("#setup-roadmap")).to_be_hidden()
            check_intro_layout(page, shots)
            page.evaluate("window.denyCamera=true")
            start(page)
            expect(page.locator("#camera-message")).to_contain_text("declined")
            expect(page.locator("#record")).to_be_disabled()
            page.locator("#open-camera").click()
            expect(page.locator("#record")).to_be_enabled()
            warning = page.locator("#tracking-message")
            for width, height in [(390, 844), (1280, 640)]:
                page.set_viewport_size({"width": width, "height": height})
                page.evaluate("simulateTracking('No mouth detected. Centre your face and keep your lips in view.')")
                expect(warning).to_contain_text("No mouth detected")
                bounds = warning.bounding_box()
                assert bounds and height * .7 < bounds["y"] + bounds["height"] <= height + 1
                page.locator("#record").click(trial=True)
                page.evaluate("simulateTracking('')")
                expect(warning).to_have_text("")
            if shots:
                illustrate_camera(page)
            check_practice_layout(page, shots)
            page.evaluate("window.badTake=true")
            record(page)
            expect(page.locator("#take-status")).to_contain_text("Too little")
            assert not saved(page)
            # A usable take goes straight to confirmation under the displayed prompt.
            record(page)
            expect(page.locator("#reading-text")).to_have_text("Hello")
            expect(page.locator("#save")).to_be_enabled()
            expect(page.locator("#skip-prediction")).to_have_count(0)
            expect(page.locator("#saved-check")).to_be_hidden()
            assert not saved(page), "An unconfirmed take was saved"
            page.locator("#retry").click()
            page.locator("#record").click()
            page.locator("#cancel-take").click()
            assert not saved(page), "A cancelled take was saved"
            muted = False
            for i, step in enumerate(steps):
                if i == 1:
                    page.locator("#pause").click()
                    expect(page.locator("#intro-description")).to_contain_text(f"1 of {total}")
                    page.locator("#show-roadmap").click()
                    expect(page.locator("#roadmap-progress")).to_contain_text(f"1 of {total}")
                    page.keyboard.press("Escape")
                    expect(page.locator("#show-roadmap")).to_be_focused()
                    page.locator("#sign-out").click()
                    expect(page.locator("#welcome")).to_be_visible()
                    page.locator("#switch-login").click()
                    page.locator("#username").fill("Reading Test")
                    page.locator("#password").fill("temporary-setup-check")
                    page.locator("#auth-submit").click()
                    expect(page.locator("#intro-description")).to_contain_text(f"1 of {total}")
                    start(page)
                expect(page.locator("#reading-text")).to_have_text(step["text"])
                if shots and step["text"] == "Yes" and step["round"] == 1:
                    page.set_viewport_size({"width": 1366, "height": 768})
                    illustrate_camera(page)
                    screenshot(page, shots, "laptop-everyday-word.png")
                if step["kind"] == "paragraph":
                    expect(page.locator("#paragraph")).to_be_visible()
                    expect(page.locator("#paragraph span[aria-current=step]")).to_have_text(step["text"])
                else:
                    label = "phrase" if " " in step["text"] else "word"
                    expect(page.locator("#short-prompt-label")).to_have_text(f"Silently mouth this {label}")
                if step == longest_step:
                    check_practice_layout(page)
                    screenshot(page, shots, "laptop-longest-prompt.png")
                if step == mute_step:
                    muted = True
                    page.locator("#practice-settings > summary").click()
                    page.locator("#sound").uncheck()
                    page.locator("#practice-settings > summary").click()
                if i == 0:
                    page.set_viewport_size({"width": 390, "height": 844})
                page.locator("#record").click()
                if step == longest_step:
                    check_practice_layout(page, action_id="finish-take")
                page.locator("#finish-take").click()
                previous_notes = page.evaluate("window.playedNotes.length")
                if i == 0:
                    page.route("**/api/account/calibration", lambda route:route.fulfill(
                        status=503,content_type="application/json",body='{"error":"Temporary save failure"}'), times=1)
                    page.locator("#save").click()
                    expect(page.locator("#network-message")).to_contain_text("Temporary save failure")
                    expect(page.locator("#save")).to_be_enabled()
                    expect(page.locator("#saved-check")).to_be_hidden()
                    assert page.evaluate("window.playedNotes.length") == previous_notes
                    assert not saved(page), "A failed save advanced progress"
                page.locator("#save").click()
                expect(page.locator("#saved-check")).to_be_visible()
                expect(page.locator("#saved-label")).to_have_text("Reading saved")
                if shots and i == 0:
                    # Capture the completed check after its brief drawing animation.
                    page.locator("#saved-check path").evaluate(
                        "(path) => Promise.all(path.getAnimations().map(a => a.finished))")
                    screenshot(page, shots, "practice-saved-390.png")
                expect(page.locator("#saved-check")).to_be_hidden()
                notes = page.evaluate("index => window.playedNotes.slice(index)", previous_notes)
                if not muted:
                    assert len(notes) == 2 and notes[0] < notes[1], notes
                else:
                    assert notes == [], notes
                if i + 1 < total:
                    expect(page.locator("#reading-count")).to_have_text(f"{i+1} of {total}")
            expect(page.locator("#complete")).to_be_visible()
            expect(page.locator("#enter-app")).to_have_attribute("href", "/live.html")
            examples = saved(page)
            assert len(examples) == total
            assert len({s["id"] for s in examples}) == total
            labels = {s["text"] for s in examples}
            assert labels == {step["text"] for step in steps}
            assert all(sum(s["text"] == label for s in examples) == (1 if label in {"One", "Two", "Three", "Four", "Five"} else 2) for label in labels)
            progress = page.locator("#setup-roadmap")
            expect(progress).to_be_visible()
            expect(page.locator("#roadmap-phrases")).to_have_attribute("data-done", "true")
            expect(page.locator("#roadmap-paragraph")).to_have_attribute("data-done", "true")
            expect(page.locator("#roadmap-voice")).to_have_attribute("aria-current", "step")
            page.set_viewport_size({"width": 390, "height": 844})
            screenshot(page, shots, "reading-progress-complete.png")
            page.keyboard.press("Escape")
            expect(page.locator("#show-completion-roadmap")).to_be_focused()
            page.locator("#show-completion-roadmap").click()
            page.locator("#roadmap-voice-link").click()
            expect(page).to_have_url(origin + "/voice-setup.html")
            expect(page.locator("#continue-without-clone")).to_have_attribute("href", "/live.html")
            expect(page.get_by_role("heading", name="Your voice")).to_be_visible()
            expect(page.locator("#cloud-status")).to_contain_text("Online voice cloning is unavailable")
            page.locator("#continue-without-clone").click()
            expect(page).to_have_url(origin + "/live.html")
            alternate = ctx.new_page()
            alternate.goto(origin + "/onboarding.html")
            expect(alternate.locator("#setup-roadmap")).to_be_visible()
            alternate.locator("#roadmap-skip").click()
            expect(alternate).to_have_url(origin + "/live.html")
            alternate.goto(origin + "/onboarding.html?next=%2Fsentence.html")
            expect(alternate.locator("#setup-roadmap")).to_be_hidden()
            alternate.locator("#show-completion-roadmap").click()
            alternate.locator("#roadmap-voice-link").click()
            expect(alternate.locator("#continue-without-clone")).to_have_attribute("href", "/live.html")
            alternate.locator("#continue-without-clone").click()
            expect(alternate).to_have_url(origin + "/live.html")
            alternate.close()
            # A previously calibrated account may have finished the original
            # 18-step plan and still be eligible for optional everyday words.
            legacy = ctx.new_page()
            def legacy_session(route):
                result = route.fetch().json()
                result["account"].update(planVersion=1, completedSteps=18)
                route.fulfill(json=result)
            legacy.route("**/api/account/session", legacy_session)
            legacy.goto(origin + "/onboarding.html")
            expect(legacy.locator("#setup-roadmap")).to_be_visible()
            expect(legacy.locator("#roadmap-progress")).to_contain_text("18 readings completed")
            expect(legacy.locator("#roadmap-final")).to_have_attribute("data-done", "false")
            expect(legacy.locator("#roadmap-voice")).to_have_attribute("aria-current", "step")
            legacy.close()
            page.goto(origin + "/live.html")
            expect(page.locator("#start")).to_be_visible()
            page.goto(origin + "/onboarding.html?manage=1")
            expect(progress).to_be_hidden()
            page.locator("#reset-readings").click()
            page.locator("#keep-readings").click()
            assert len(saved(page)) == total
            page.locator("#reset-readings").click()
            page.locator("#remove-readings").click()
            expect(page.locator("#summary-count")).to_contain_text(f"0 of {total}")
            assert not saved(page)
            ctx.close()

            mobile = browser.new_context(viewport={"width": 375, "height": 812}, is_mobile=True)
            small = mobile.new_page()
            small.goto(origin + "/onboarding.html?next=https://example.org")
            expect(small.locator("#welcome")).to_be_visible()
            assert small.evaluate("document.documentElement.scrollWidth <= innerWidth")
            screenshot(small, shots, "mobile-account.png")
            small.route("**/api/account/guest", lambda route: route.fulfill(
                status=403, content_type="application/json",
                body='{"code":"origin","error":"Guest request was declined."}'), times=1)
            small.locator("#guest").click()
            expect(small.locator("#guest-help")).to_contain_text("Guest request was declined.")
            expect(small.locator("#guest")).to_be_enabled()
            small.locator("#guest").click()
            expect(small.locator("#intro")).to_be_visible()
            expect(small.locator("#signed-user")).to_have_text("Guest")
            expect(small.locator("#setup-roadmap")).to_be_visible()
            small.locator("#dismiss-roadmap").click()
            small.reload()
            expect(small.locator("#intro")).to_be_visible()
            small.locator("#use-typing").click()
            expect(small.locator("#enter-app")).to_have_attribute("href", "/live.html#type")
            expect(small.locator("#setup-roadmap")).to_be_hidden()
            assert not saved(small)
            small.locator("#typing-voice-setup").click()
            expect(small.get_by_role("heading", name="Your voice")).to_be_visible()
            assert small.evaluate("document.documentElement.scrollWidth <= innerWidth")
            small.locator("#continue-without-clone").click()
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
    print("PASS: account gate, consent, camera recovery, bottom warning, all guided readings, "
          "retry, resume, saved progress, voice setup handoff, optional skip, typed entry and sample removal.")


if __name__ == "__main__":
    main()
