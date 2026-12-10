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


def image(code, phase, rest_noise=False):
    frame = bytearray(88 * 88)
    for y in range(88):
        for x in range(88):
            central = 17 <= x < 72 and 23 <= y < 65
            moving = code and central
            checker = ((x // 4) + (y // 4)) % 2
            shade = 66 + 108 * checker
            # Distinct moving textures keep a skipped frame from looking
            # identical to the preceding frame at the real camera scheduler.
            if moving:
                shade = 42 + (33 * (x // 4) + 21 * (y // 4) + 57 * phase) % 172
            if rest_noise and central:
                shade += 14 if checker else -14
            frame[y * 88 + x] = 24 * code if y >= 76 and x < 16 else shade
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


def start_replay(page, origin, script, pause_setting=None):
    images = {(word, phase): image(WORDS.index(word), phase) for word in WORDS for phase in range(8)}
    # Switch between two resting textures every 400 ms. Each transition
    # creates one frame of central motion energy, with no sustained movement.
    rest = [images["", 0], image(0, 0, rest_noise=True)]
    untracked = bytes(88 * 88)  # Fails the real crop's contrast and lighting checks.
    frames = []
    for word, count in script:
        for index in range(count):
            if word is None:
                frames.append(untracked)
            elif word == "noisy rest":
                frames.append(rest[(index // 10) % 2])
            else:
                frames.append(images[word, index % 8])
    page.goto(origin + "/live.html")
    if pause_setting:
        page.select_option("#phrase-pause", pause_setting)
    page.evaluate(REPLAY, {"bytes": base64.b64encode(b"".join(frames)).decode(), "count": len(frames)})
    page.click("#start")
    page.wait_for_function("document.querySelector('#capture-state').classList.contains('live')")
    page.evaluate("bench.clock=performance.now()")
    return len(frames)


def exercise(page, origin, gap_frames=13, pause_setting=None, expected_default=None):
    # Pre-roll, introduction with a conversational pause, a turn-ending silence,
    # and a separate continuous sentence that spans the rolling model window.
    script = [("", 12), ("HELLO", 12), ("MY", 12), ("", gap_frames), ("NAME", 12), ("IS", 12),
              ("noisy rest", 115), ("NICE", 24), ("TO", 28), ("MEET", 28), ("YOU", 28), ("TODAY", 24)]
    count = start_replay(page, origin, script, pause_setting)
    if expected_default is not None:
        expect(page.locator("#phrase-pause")).to_have_value(expected_default)
    # The source continues sending static frames during setup. Schedule Finish
    # shortly after the last motion, while auto-end is still waiting for silence.
    page.evaluate("""n=>{
      setTimeout(()=>{bench.finishedByButton=true;document.querySelector('#flush').click();},
        bench.clock+n*40+120-performance.now());
    }""", count)
    rows = page.locator("#history .line")
    first = "HELLO MY NAME IS"
    second = "NICE TO MEET YOU TODAY"
    # Inspect during the conversational gap before the mouth starts moving again.
    page.wait_for_function("ms=>performance.now()-bench.clock>=ms", arg=(36+gap_frames-4)*40)
    if rows.count():
        outcomes = page.evaluate('bench.events.filter(e=>e.kind!=="draft")')
        raise AssertionError(f"Quiet inside the introduction created a transcript entry: {outcomes}")
    draft_events = page.evaluate("bench.events.filter(e=>e.kind==='draft')")
    assert any(e["text"] == "HELLO MY" for e in draft_events), f"Opening previews: {draft_events}"
    expect(rows).to_have_text([first], timeout=5600)
    natural_end = next(e for e in page.evaluate("bench.events") if e["kind"] == "final")
    # Live timestamps each captured frame. The browser can skip generated
    # frames, so compare to the last movement Live observed, not the source clock.
    rest_to_final = natural_end["resultAgeMs"] / 1000
    pause = float(page.locator("#phrase-pause").input_value())
    assert pause - .16 <= rest_to_final <= pause + .45, f"End after {rest_to_final:.2f}s of rest (setting {pause}s)"
    assert page.locator("#stop").is_visible(), "Ending a sentence stopped the camera session"
    # The long turn has crossed the model's 4.25 s window and still has
    # movement left. A model window must not count as another saved turn.
    page.wait_for_function("ms=>performance.now()-bench.clock>=ms", arg=(count-10)*40)
    assert rows.all_text_contents() == [first], "A rolling recognition window was saved as a separate phrase"
    page.wait_for_function("bench.finishedByButton===true",timeout=14000)
    expect(rows).to_have_text([second, first], timeout=1000)
    page.wait_for_timeout(600)
    expect(rows).to_have_text([second, first])
    page.click("#stop")
    expect(page.locator("#start")).to_be_visible()
    expect(rows).to_have_text([second, first])
    print(f"PASS: {gap_frames / 25:.2f} s inside HELLO MY NAME IS stayed together; "
          f"noisy rest finished it in {rest_to_final:.2f} s. The camera kept listening "
          "and Finish saved the next long sentence once.")


def exercise_tracking(page, origin):
    # A brief blackout overlaps the automatic end deadline, then the mouth
    # immediately resumes. A later, sustained blackout is a capture issue.
    script = [("", 12), ("NICE", 20), ("", 16), (None, 6), ("TO", 14), ("MEET", 16),
              ("", 58), ("YOU", 25), (None, 24), ("", 30)]
    start_replay(page, origin, script)
    rows = page.locator("#history .line")
    expect(rows).to_have_text(["NICE TO MEET"], timeout=7200)
    page.wait_for_function("bench.events.some(e=>e.kind==='drop' && e.decision==='tracking')", timeout=6500)
    expect(rows).to_have_text(["YOU", "NICE TO MEET"])
    assert page.locator("#stop").is_visible()
    page.click("#stop")
    expect(page.locator("#start")).to_be_visible()
    print("PASS: a 240 ms tracking gap at the end deadline kept NICE TO MEET together. "
          "Sustained tracking loss was reported as a capture issue.")


def exercise_pause_setting(page, origin, pause):
    start_replay(page, origin, [("", 12), ("HELLO", 24), ("", 65)], str(pause))
    expect(page.locator("#history .line")).to_have_text(["HELLO"], timeout=5000)
    final = next(e for e in page.evaluate("bench.events") if e["kind"] == "final")
    rest_to_final = final["resultAgeMs"] / 1000
    assert pause - .16 <= rest_to_final <= pause + .45, f"Setting {pause}s finished at {rest_to_final:.2f}s"
    page.click("#stop")
    expect(page.locator("#start")).to_be_visible()
    print(f"PASS: the {pause:.2f} s setting finished HELLO after {rest_to_final:.2f} s of rest.")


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
                        page = browser.new_page()
                        exercise(page, origin, expected_default=None if args.overlay else "0.75")
                        exercise(page, origin, gap_frames=50, pause_setting="3")
                        exercise_tracking(page, origin)
                        for pause in [1.2, 1.5]:
                            exercise_pause_setting(page, origin, pause)
                    finally:
                        browser.close()
            finally:
                server.shutdown()


if __name__ == "__main__":
    main()
