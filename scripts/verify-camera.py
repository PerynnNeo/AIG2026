"""Exercise camera recovery in Rentak using Chromium's generated video."""
import argparse
from playwright.sync_api import expect, sync_playwright
from qa_server import browser_check_target


def verify_capture_screens(browser, origin, cookies):
    context = browser.new_context()
    context.add_cookies(cookies)
    context.grant_permissions(["camera"], origin=origin)
    context.add_init_script("""
        const devices = navigator.mediaDevices;
        const getStream = devices.getUserMedia.bind(devices);
        window.requests = []; window.streams = {};
        devices.getUserMedia = async options => {
          const id = requests.push(options);
          if (id === 1) await new Promise(resolve => window.unblock = resolve);
          return streams[id] = await getStream(options);
        };
    """)
    screens = [
        ("/sentence.html", "#rehearsal-camera", "#camera-on", "#off", "#record"),
        ("/index.html#teach", "#cue-camera", "#power", "#power", "#camera-feed")
    ]
    for route, selector, start, stop, ready in screens:
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto(origin + route)
        if route.endswith("#teach"):
            page.locator("#tracking-mode").select_option("patch")
        picker = page.locator(selector)
        expect(picker.locator("option").nth(1)).to_be_attached()
        picker.select_option(index=1)
        page.locator(start).click()
        page.wait_for_function("typeof unblock === 'function'")
        expect(page.locator(stop)).to_contain_text("Cancel")
        page.locator(stop).click()
        page.locator(start).click()
        expect(page.locator(ready)).to_be_visible(timeout=15000)
        page.evaluate("unblock()")
        page.wait_for_function("""streams[1]?.getVideoTracks()[0].readyState === 'ended' &&
            streams[2]?.getVideoTracks()[0].readyState === 'live'""")
        assert page.evaluate("""requests.every(c => c.audio === false &&
            c.video.deviceId.exact === requests[0].video.deviceId.exact)""")
        page.locator(stop).click()
        page.wait_for_function("streams[2].getVideoTracks()[0].readyState === 'ended'")
        assert not errors, errors
        page.close()
    context.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("url", nargs="?", help="Optional existing local server; set RENTAK_TEST_USERNAME and RENTAK_TEST_PASSWORD.")
    with browser_check_target(parser.parse_args().url) as (origin, authorize), sync_playwright() as playwright:
        browser = playwright.chromium.launch(args=[
            "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"
        ])
        page = browser.new_page()
        authorize(page.context, origin)
        page.context.grant_permissions(["camera"], origin=origin)
        page.add_init_script("""
            const devices = navigator.mediaDevices;
            const original = devices.getUserMedia.bind(devices);
            window.attempts = [];
            window.streams = [];
            window.fault = 'once';
            devices.getUserMedia = async constraints => {
              window.attempts.push(constraints);
              if (window.fault === 'always' || window.attempts.length === 1)
                throw new DOMException('Timeout starting video source', 'NotReadableError');
              const stream = await original(constraints);
              window.streams.push(stream);
              return stream;
            };
        """)
        model_requests = []
        page.on("request", lambda req: model_requests.append(req.url) if ".onnx" in req.url else None)
        page.goto(origin + "/live.html")
        picker = page.locator("#camera-input")
        expect(picker.locator("option").nth(1)).to_be_attached()
        picker.select_option(index=1)
        page.locator("#camera-test").click()
        expect(page.locator("#camera-result")).to_contain_text("delivered video", timeout=35000)
        assert page.evaluate("attempts.length") == 2
        assert page.evaluate("attempts.every(c => c.audio === false)")
        assert page.evaluate("attempts[0].video.deviceId.exact === attempts[1].video.deviceId.exact")
        assert page.evaluate("streams[0].getTracks().every(t => t.readyState === 'ended')")

        page.evaluate("window.fault = 'always'")
        page.locator("#start").click()
        expect(page.locator("#session-status")).to_contain_text("selected camera could not start", timeout=35000)
        expect(page.locator("#start")).to_be_visible()
        expect(page.locator("#camera-input")).to_be_enabled()
        assert not model_requests, model_requests
        verify_capture_screens(browser, origin, page.context.cookies())
        browser.close()
        print("PASS: selected camera recovered from startup timeout, delivered video and released all tracks. A persistent failure surfaced before model download.")
        print("PASS: Rehearsal and Word cues cancelled pending captures, restarted on the selected camera and released late and active tracks.")


if __name__ == "__main__":
    main()
