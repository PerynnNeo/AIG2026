"""Exercise Live's real camera scheduler and transcript with known visual word labels."""
import argparse
import base64
import json
import shutil
import tempfile
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from bench_live_captions import REPLAY, ROOT, TRACKER

# The lower left of each generated mouth image carries the word's ID. The
# real motion detector sees changing contrast in the middle and a still image
# during pauses. The test decoder reads only IDs actually present in its crop.
WORDS = ["", "HELLO", "MY", "NAME", "IS", "NICE", "TO", "MEET", "YOU", "TODAY"]
DECODER = """
const labels=LABELS;
self.onmessage=({data})=>{
  const {id,type}=data;
  if(type==='load'){
    self.postMessage({id,type:'result',value:{runtimeInfo:{backend:'native',threads:1}}});
    return;
  }
  const pixels=new Uint8Array(data.pixels),words=[];
  let previous=0;
  for(let i=0;i<data.count;i++){
    const code=Math.round(pixels[i*88*88+80*88+8]/24);
    if(code>0 && labels[code]){
      if(code!==previous)words.push({text:labels[code],start:i/25,end:(i+1)/25,score:.99});
      else words.at(-1).end=(i+1)/25;
    }
    previous=code;
  }
  const text=words.map(w=>w.text).join(' ');
  const value={text,words,hypotheses:[{text,words,visualLogScore:0}],elapsed:1,modelMs:1};
  self.postMessage({id,type:'result',value});
};
""".replace("LABELS", json.dumps(WORDS))


def image(code, phase):
    frame = bytearray(88 * 88)
    for y in range(88):
        for x in range(88):
            moving = code and 17 <= x < 72 and 23 <= y < 65
            checker = ((x // 4) + (y // 4) + (phase if moving else 0)) % 2
            frame[y * 88 + x] = 24 * code if y >= 76 and x < 16 else 66 + 108 * checker
    return frame


class FixtureSite(SimpleHTTPRequestHandler):
    def do_GET(self):
        content = {"/sentence-worker.js": DECODER, "/sentence-camera.js": TRACKER}.get(self.path)
        if content is None:
            return super().do_GET()
        body = content.encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/javascript")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def exercise(page, origin, gap_frames=23, pause_setting=None):
    # Pre-roll, introduction with a conversational pause, a turn-ending silence,
    # and a separate continuous sentence that spans the rolling model window.
    script = [("", 12), ("HELLO", 12), ("MY", 12), ("", gap_frames), ("NAME", 12), ("IS", 12),
              ("", 115), ("NICE", 24), ("TO", 28), ("MEET", 28), ("YOU", 28), ("TODAY", 24)]
    images = {(word, phase): image(WORDS.index(word), phase) for word in WORDS for phase in (0, 1)}
    frames = [images[word, i % 2] for word, length in script for i in range(length)]
    page.goto(origin + "/live.html")
    if pause_setting:
        page.select_option("#phrase-pause", pause_setting)
    page.evaluate(REPLAY, {"bytes": base64.b64encode(b"".join(frames)).decode(), "count": len(frames)})
    page.click("#start")
    page.wait_for_function("document.querySelector('#capture-state').classList.contains('live')")
    # The source continues sending static frames during setup. Schedule Finish
    # shortly after the last motion, while auto-end is still waiting for silence.
    page.evaluate("""n=>{
      bench.clock=performance.now();
      setTimeout(()=>{bench.finishedByButton=true;document.querySelector('#flush').click();},n*40+120);
    }""", len(frames))
    rows = page.locator("#history .line")
    first = "HELLO MY NAME IS"
    second = "NICE TO MEET YOU TODAY"
    # Inspect during the gap, after the old early endpoint would have fired.
    page.wait_for_function("ms=>performance.now()-bench.clock>=ms", arg=(36+gap_frames-4)*40)
    assert rows.count() == 0, f"Quiet inside the introduction created a transcript entry: {rows.all_text_contents()}"
    assert any(e["kind"] == "draft" and e["text"] == "HELLO MY"
               for e in page.evaluate("bench.events")), "Live did not preview the opening words"
    expect(rows).to_have_text([first], timeout=5600)
    # The long turn has crossed the model's 4.25 s window and still has
    # movement left. A model window must not count as another saved turn.
    page.wait_for_function("ms=>performance.now()-bench.clock>=ms", arg=(len(frames)-10)*40)
    assert rows.all_text_contents() == [first], "A rolling recognition window was saved as a separate phrase"
    page.wait_for_function("bench.finishedByButton===true",timeout=14000)
    expect(rows).to_have_text([second, first], timeout=1000)
    page.wait_for_timeout(600)
    expect(rows).to_have_text([second, first])
    page.click("#stop")
    expect(page.locator("#start")).to_be_visible()
    expect(rows).to_have_text([second, first])
    print(f"PASS: {gap_frames / 25:.2f} s pause kept HELLO MY NAME IS together, opening words previewed, "
          "long silence separated two turns, and Finish saved the long turn once.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--overlay", type=Path, help="Original Live source files for a before/after comparison")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as temporary:
        webroot = Path(temporary)
        shutil.copytree(ROOT / "public", webroot, dirs_exist_ok=True)
        if args.overlay:
            shutil.copytree(args.overlay, webroot, dirs_exist_ok=True)
        with ThreadingHTTPServer(("127.0.0.1", 0), partial(FixtureSite, directory=webroot)) as server:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                with sync_playwright() as p:
                    browser = p.chromium.launch(args=["--mute-audio"])
                    try:
                        origin = f"http://127.0.0.1:{server.server_port}"
                        exercise(browser.new_page(), origin)
                        exercise(browser.new_page(), origin, gap_frames=50, pause_setting="3")
                    finally:
                        browser.close()
            finally:
                server.shutdown()


if __name__ == "__main__":
    main()
