"""Run the visual-model and camera acceptance checks using Python Playwright and Chromium."""
import argparse
import base64
from playwright.sync_api import expect
from playwright.sync_api import sync_playwright
from qa_server import browser_check_target

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("url", nargs="?", help="Optional existing local server; set RENTAK_TEST_USERNAME and RENTAK_TEST_PASSWORD.")
    with browser_check_target(parser.parse_args().url) as (origin, authorize), sync_playwright() as playwright:
        browser = playwright.chromium.launch(args=[
            "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"
        ])
        page = browser.new_page()
        authorize(page.context, origin)
        page.goto(origin + "/live.html")
        page.get_by_text("Reader timing", exact=True).click()
        page.locator("#warm-reader").click()
        previous = ""
        for _ in range(480):
            page.wait_for_timeout(1000)
            message = page.locator("#warm-status").inner_text()
            if message != previous:
                print(message, flush=True)
                previous = message
            if "Reader prepared in" in message:
                break
            if page.locator("#warm-reader").inner_text() == "Prepare reader without camera":
                raise RuntimeError(message)
        else:
            raise TimeoutError("The model check did not finish within eight minutes.")

        # A moving square exercises playback and tracking failure without filming a person.
        encoded = page.evaluate("""async () => {
          const canvas=document.createElement('canvas');
          canvas.width=160; canvas.height=120;
          const ctx=canvas.getContext('2d'), stream=canvas.captureStream(25);
          const recorder=new MediaRecorder(stream,{mimeType:'video/webm;codecs=vp8'}), parts=[];
          const stopped=new Promise(resolve=>{recorder.onstop=resolve;});
          recorder.ondataavailable=e=>parts.push(e.data);
          recorder.start();
          for(let i=0;i<55;i++){
            ctx.fillStyle='#eee';ctx.fillRect(0,0,160,120);
            ctx.fillStyle='#333';ctx.fillRect(i,30,20,20);
            await new Promise(resolve=>setTimeout(resolve,40));
          }
          recorder.stop(); await stopped; stream.getTracks().forEach(t=>t.stop());
          const bytes=new Uint8Array(await new Blob(parts).arrayBuffer());
          return btoa(Array.from(bytes,b=>String.fromCharCode(b)).join(''));
        }""")
        page.goto(origin + "/live.html")
        page.get_by_text("Replay and measure a turn").click()
        page.locator("#replay-file").set_input_files({
            "name": "no-face.webm", "mimeType": "video/webm", "buffer": base64.b64decode(encoded)
        })
        page.locator("#speech-mode-predictive").check()
        page.locator("#start").click()
        expect(page.locator("#replay-status")).to_contain_text("Clip finished", timeout=120000)
        expect(page.locator("#start")).to_be_visible(timeout=30000)
        expect(page.locator("#history")).to_be_empty()
        print("PASS: muted recorded input finished with no invented phrase or webcam permission.", flush=True)

        # Exercise the actual getUserMedia path with Chromium's generated test pattern.
        page.context.grant_permissions(["camera"], origin=origin)
        page.locator("#use-camera").click()
        page.locator("#start").click()
        page.wait_for_function("""() => document.querySelector('#video-state').textContent === 'On'
            || document.querySelector('#capture-state').textContent === 'Stopped'""", timeout=90000)
        assert page.locator("#video-state").inner_text() == "On", page.locator("#session-status").inner_text()
        tracks = page.locator("#cam").evaluate("(v) => v.srcObject.getTracks().map(t => t.kind)")
        assert tracks == ["video"], tracks
        expect(page.locator("#history")).to_be_empty()
        page.locator("#stop").click()
        expect(page.locator("#start")).to_be_visible(timeout=30000)
        assert page.locator("#cam").evaluate("(v) => !v.srcObject || v.srcObject.getTracks().every(t => t.readyState === 'ended')")
        print("PASS: simulated webcam opened video only, captured frames and released the camera.", flush=True)

if __name__ == "__main__":
    main()
