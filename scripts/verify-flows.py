"""Exercise the local Rentak app and handover in an isolated, disposable account store."""
import argparse
import io
import csv
import json
import math
import struct
import wave
from playwright.sync_api import sync_playwright, expect
from browser_account import prepare_disposable_account
from qa_server import temporary_rentak_server


def example_audio(seconds=0.5):
    data = io.BytesIO()
    with wave.open(data, "wb") as wav:
        wav.setparams((1, 2, 24000, 0, "NONE", "uncompressed"))
        wav.writeframes(b"".join(struct.pack("<h", round(1600 * math.sin(i / 19))) for i in range(round(24000 * seconds))))
    return data.getvalue()


def main():
    argparse.ArgumentParser(description=__doc__).parse_args()
    clip = example_audio()
    with temporary_rentak_server() as origin, sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        context = browser.new_context(accept_downloads=True)
        prepare_disposable_account(context, origin)
        page = context.new_page()
        errors, spoken = [], []
        page.on("pageerror", lambda error: errors.append(str(error)))
        current = {"configured": True, "source": "none", "ready": False, "requiresVerification": False,
                   "canDelete": False, "name": "", "confirmed": False, "revision": None}

        def voice_route(route):
            operation = route.request.url.rsplit("/", 1)[-1]
            if operation == "clone" and route.request.method == "POST":
                assert b'name="consent"' in route.request.post_data_buffer
                current.update(source="clone", name="Test voice", ready=True, canDelete=True, revision="test-voice")
                route.fulfill(status=201, json=current)
            elif operation == "clone" and route.request.method == "DELETE":
                current.update(source="none", name="", ready=False, canDelete=False, confirmed=False, revision=None)
                route.fulfill(json=current)
            elif operation == "selection":
                assert route.request.post_data == current["revision"]
                current.update(confirmed=True)
                route.fulfill(json=current)
            elif operation == "status":
                route.fulfill(json=current)
            elif operation == "speak":
                assert current["ready"]
                payload = route.request.post_data_json
                if payload.get("confirmedOnly"):
                    assert current["confirmed"] and payload["revision"] == current["revision"]
                spoken.append(payload["text"])
                route.fulfill(content_type="audio/wav", body=clip)
            else:
                raise AssertionError(operation)

        context.route("**/api/voice/**", voice_route)
        page.goto(origin + "/")
        expect(page.get_by_role("heading", name="Live conversation")).to_be_visible()
        page.locator("#setup").click()
        expect(page.locator("#voice-provider")).to_have_value("device")
        page.locator("#voice-provider").select_option("local")
        expect(page.locator("#ref")).to_be_disabled()
        page.locator("#voice-consent").check()
        page.locator("#ref").set_input_files({"name":"generated-tone.wav","mimeType":"audio/wav","buffer":example_audio(5)})
        expect(page.locator("#remember")).to_be_enabled()
        page.locator("#remember").check()
        expect(page.locator("#voice-note")).to_contain_text("saved in this browser")
        page.reload()
        page.locator("#setup").click()
        page.locator("#voice-provider").select_option("local")
        expect(page.locator("#remember")).to_be_checked()
        page.locator("#forget").click()
        expect(page.locator("#voice-note")).to_contain_text("removed from this session and this device")
        page.reload()
        page.locator("#predictive-enabled").select_option("predictive")
        page.locator("#setup").click()
        page.locator("#voice-provider").select_option("local")
        expect(page.locator("#remember")).not_to_be_checked()
        expect(page.locator("#ref-info")).to_have_text("No recording selected.")
        page.get_by_role("link", name="Set up or change your cloned voice").click()
        expect(page.locator("#cloud-status")).to_contain_text("Choose a recording")
        page.locator("#clone-name").fill("Test voice")
        page.locator("#clone-sample").set_input_files({"name":"consented-test.wav","mimeType":"audio/wav","buffer":clip})
        expect(page.locator("#create-clone")).to_be_disabled()
        page.locator("#clone-consent").check()
        page.locator("#create-clone").click()
        expect(page.locator("#sample-audio")).to_be_visible()
        expect(page.locator("#confirm-voice")).to_be_disabled()
        page.locator("#sample-audio").evaluate("audio => audio.play()")
        expect(page.locator("#confirm-voice")).to_be_enabled()
        sample = "Hello, this is what I sound like when I use asecondvoice."
        assert spoken == [sample] and not current["confirmed"]
        page.locator("#confirm-voice").click()
        expect(page.locator("#start")).to_be_visible()
        page.locator("#setup").click()
        expect(page.locator("#voice-provider")).to_have_value("cloud")
        page.locator("#settings .close").click()
        with page.expect_popup() as window:
            page.locator("#call-audience").click()
        audience = window.value
        audience.locator("#arm").click()
        expect(audience.locator("#status")).to_contain_text("Audio enabled")
        assert audience.locator("video, textarea, input[type=file]").count() == 0
        reply = "Could you pass that to Mum?"
        expect(page.locator("#typed-words")).to_be_visible()
        page.locator("#typed-words").fill(reply)
        expect(audience.locator("#released")).to_have_text("Waiting for a released message.")
        page.locator("#typed-show").click()
        expect(audience.locator("#released")).to_have_text(reply)
        assert len(spoken) == 1
        page.locator("#voice-toggle").click()
        expect(page.locator("#voice-toggle")).to_have_attribute("aria-pressed", "true")
        page.locator("#typed-speak").click()
        expect(page.locator("#history")).to_contain_text("Spoken", timeout=15000)
        assert spoken == [sample, reply]
        expect(page.locator("#history .record")).to_have_count(1)
        expect(page.locator("#history")).to_contain_text("Typed reply")
        page.locator("#typed-words").fill("Could you pass that to Dad?")
        expect(audience.locator("#released")).to_have_text(reply)
        page.locator("#typed-show").click()
        expect(audience.locator("#released")).to_have_text("Could you pass that to Dad?")
        assert len(spoken) == 2
        audience.close()
        page.get_by_text("Replay and measure a turn").click()
        page.locator("#trial-method").select_option("typing")
        page.locator("#trial-setup").select_option("warm")
        page.locator("#trial-start").click()
        page.locator("#trial-stop").click()
        page.locator("#trial-outcome").select_option("assisted")
        page.locator("#trial-repairs").fill("1")
        page.locator("#trial-finish").click()
        with page.expect_download() as exported:
            page.locator("#export-trace").click()
        timing = json.loads(exported.value.path().read_text(encoding="utf-8"))
        observation = timing["trials"][0]
        assert observation["outcome"] == "assisted" and observation["repairs"] == 1
        assert observation["source"] == "typing" and observation["warmup"] == "warm"
        assert timing["listenerSummary"][0]["medianMs"] == observation["elapsedMs"]

        page.goto(origin + "/sentence.html")
        page.locator("#review").fill("Thursday after four.")
        page.locator("summary").filter(has_text="ElevenLabs voice").click()
        page.locator("#cloud-speak").click()
        expect(page.locator("#save-audio")).to_be_visible()
        assert spoken[-1] == "Thursday after four."
        with page.expect_download() as saved_audio:
            page.locator("#save-audio").click()
        assert saved_audio.value.path().read_bytes()[:4] == b"RIFF"
        page.locator("#review").fill("Thursday after five.")
        expect(page.locator("#save-audio")).not_to_be_visible()

        page.goto(origin + "/communication.html#matched=kopi")
        expect(page.get_by_role("heading",name="Review message")).to_be_visible()
        page.get_by_role("button",name="Adjust details").click()
        page.get_by_role("button",name="teh-o kosong").click()
        page.get_by_role("button",name="Review choices").click()
        page.get_by_role("button",name="Show silently").click()
        expect(page.locator(".partner-card .quote")).to_contain_text("teh-o kosong")
        page.goto(origin + "/index.html#teach")
        expect(page.get_by_role("heading",name="Teach your cues")).to_be_visible()
        page.goto(origin + "/index.html#recognize")
        page.locator("#example-mode").click()
        page.locator("#sample-choice").select_option("kopi")
        expect(page.locator("#decision .pill")).to_have_text("Matched")
        page.locator("#sample-choice").select_option("still")
        expect(page.locator("#decision .pill")).to_have_text("Retake")
        expect(page.locator("#decision [data-share]")).to_have_count(0)

        page.goto(origin + "/communication.html#lab")
        page.locator("#lab-method").select_option("typing")
        page.get_by_role("button",name="Start observed trial").click()
        page.get_by_role("button",name="Stop timer").click()
        page.locator("#listener-result").select_option("yes")
        page.locator("#trial-retries").fill("2")
        page.get_by_role("button",name="Save observed trial").click()
        page.get_by_role("button",name="Export CSV").click()
        with page.expect_download() as export_csv:
            page.get_by_role("button",name="Download CSV").click()
        with export_csv.value.path().open(encoding="utf-8",newline="") as data:
            record, = csv.DictReader(data)
        assert (record["source"],record["method"],record["retries"]) == ("observer","typing","2")

        page.goto(origin + "/communication.html#clinic")
        page.get_by_role("button",name="Start loan session").click()
        expect(page.locator("#rail")).not_to_contain_text("Test lab")
        page.goto(origin + "/live.html")
        expect(page).to_have_url(origin + "/communication.html#speak")
        page.locator("#rail").get_by_role("button",name="Finish loan session").click()
        page.get_by_role("button",name="End and clear loan").click()
        expect(page.get_by_role("heading",name="Clinic setup")).to_be_visible()
        page.locator('a[href="handover.html"]').click()
        other_tab = context.new_page()
        other_tab.goto(origin + "/sentence.html")
        observed_key = page.evaluate("rentakStorageKey('silent-speech.wireframe.observed.v1')")
        assert page.evaluate("key => !!localStorage.getItem(key)", observed_key)
        page.locator("#handover-check").check()
        page.locator("#handover-confirm").click()
        expect(page.locator("#welcome")).to_be_visible()
        expect(other_tab.locator("#welcome")).to_be_visible()
        assert not page.evaluate("key => localStorage.getItem(key)", observed_key)
        assert context.request.get(origin + "/api/account/session").json()["account"] is None
        assert not current["ready"]
        assert not errors, errors
        print("PASS: Live, private typed replies, Audience audio, cloud consent, WAV, cue review, timing and CSV exports, loan and cross-tab handover.")
        browser.close()


if __name__ == "__main__":
    main()
