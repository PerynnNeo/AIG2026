"""Compare Rehearsal crop detail and greedy recognition with equal landmarks.

Requires a running Rentak server, its prepared native reader, Python Playwright
and Chromium, and opencv-python-headless. Pass --fetch to download four fixed
public research clips from SPECTRE and their LRS3 reference text to .rentak.
The 224px source face is drawn at native size on a 640x480 test canvas. All
three conditions use the same BlazeFace results and symmetric offline smoothing.
No webcam, microphone, personal video, or audio decoding is involved in scoring.
"""

import argparse
import base64
import json
from pathlib import Path
from urllib.request import urlopen

import cv2
import numpy as np
from playwright.sync_api import sync_playwright
from browser_account import sign_in_test_account

from benchmark_cached_vsr import normalize_words, word_errors, words
from native_reader import Reader


IDS = ["0Fi83BHQsMA_00002", "OzA6jRYjVQs_00004", "PbgB2TaYhio_00007", "QoT0S2vu9m4_00002"]
VIDEO_ROOT = "https://raw.githubusercontent.com/filby89/spectre/0b339a8486ab0869466d145628be03c56eb6c2b9/samples/LRS3/"
REF_ROOT = "https://huggingface.co/datasets/zhaoyang9425/Custom-LRS3/resolve/8d06ab6359dd98664be13abd7c93761d583bf17a/"


def prepare(folder):
    folder.mkdir(parents=True, exist_ok=True)
    for clip_id in IDS:
        filename = clip_id + ".mp4"
        if not (folder / filename).exists():
            (folder / filename).write_bytes(urlopen(VIDEO_ROOT + filename, timeout=30).read())
    paths, labels = [urlopen(REF_ROOT + f, timeout=30).read().decode().splitlines()
                     for f in ("test.tsv", "test.wrd")]
    if len(paths) != len(labels) + 1:
        raise ValueError("Unpaired test references")
    text_by_id = {line.split()[0]: label for line, label in zip(paths[1:], labels)}
    refs = {key: text_by_id["test/" + "/".join(key.rsplit("_", 1))] for key in IDS}
    (folder / "refs.json").write_text(json.dumps(refs), encoding="utf-8")


CAPTURE = """async ({images,faceScale}) => {
  const {prepareUtterance,grayPixels,similarity}=await import('./sentence-signal.js');
  const {getPoints,readRehearsalFrame}=await import('./sentence-camera.js');
  function context(w,h){
    const c=document.createElement('canvas');c.width=w;c.height=h;
    return c.getContext('2d',{willReadFrequently:true});
  }
  const native=context(640,480),tracker=context(384,288),detail=context(1,1);
  const ref=window.auditTracker.landmarks, baseline=[], compact=[], original=[], legacy=[], landmarks=[], addedWidths=[];
  let previousAngle=null,maxAddedRotation=0;
  for (let i=0;i<images.length;i++){
    const bytes=Uint8Array.from(atob(images[i]),x=>x.charCodeAt(0));
    const frame=await createImageBitmap(new Blob([bytes],{type:'image/png'}));
    native.fillStyle='#505050';native.fillRect(0,0,640,480);
    const fw=frame.width*faceScale,fh=frame.height*faceScale;
    native.drawImage(frame,(640-fw)/2,(480-fh)/2,fw,fh);frame.close();
    tracker.drawImage(native.canvas,0,0,384,288);
    window.auditStamp=(window.auditStamp||0)+40;
    const faces=window.auditTracker.detector.detectForVideo(tracker.canvas,window.auditStamp).detections;
    const pts=faces.length===1?getPoints(faces[0],384,288,640,480):null,common={t:i/25,pts,multi:faces.length>1};
    landmarks.push(pts);
    const oldPts=faces.length===1?getPoints(faces[0],384,288):null;
    if(pts){
      const angle=Math.atan2(pts[1][1]-pts[0][1],pts[1][0]-pts[0][0])*180/Math.PI;
      if(!oldPts){
        const {a,b}=similarity(pts,ref);addedWidths.push(88*(640/384)/Math.hypot(a,b));
        if(previousAngle!==null)maxAddedRotation=Math.max(maxAddedRotation,Math.abs(angle-previousAngle));
      }
      previousAngle=angle;
    }else previousAngle=null;
    baseline.push({...common,w:384,h:288,gray:grayPixels(tracker.getImageData(0,0,384,288).data)});
    legacy.push({...baseline.at(-1),pts:oldPts});
    compact.push({...common,...readRehearsalFrame(native.canvas,tracker,detail,pts,ref)});
    original.push({...common,w:640,h:480,gray:grayPixels(native.getImageData(0,0,640,480).data),
      samplePlane:{scaleX:640/384,scaleY:480/288,offsetX:0,offsetY:0}});
  }
  function pack(frames){
    const {pixels}=prepareUtterance(frames,ref);let result='';
    for(let i=0;i<pixels.length;i+=8192)result+=String.fromCharCode(...pixels.subarray(i,i+8192));
    return btoa(result);
  }
  const result={landmarks,ref,addedWidths,maxAddedRotation};
  try{result.legacy=pack(legacy);}catch(error){result.legacyHold=error.message;}
  try{return {...result,thumbnail:pack(baseline),compact:pack(compact),original:pack(original)};}
  catch(error){return {...result,hold:error.message};}
}"""


def video_frames(path):
    source = cv2.VideoCapture(str(path))
    if not source.isOpened() or abs(source.get(cv2.CAP_PROP_FPS) - 25) > .01:
        raise ValueError("Expected a 25fps evaluation video")
    try:
        while True:
            ok, frame = source.read()
            if not ok:
                break
            yield base64.b64encode(cv2.imencode(".png", frame)[1]).decode()
    finally:
        source.release()


def transform_differences(landmarks, reference):
    """On detected frames, compare ordinary and upstream LMEDS map at four landmarks."""
    ref = np.asarray(reference, np.float32)
    for points in landmarks:
        if points is None:
            continue
        points = np.asarray(points, np.float32)
        robust, _ = cv2.estimateAffinePartial2D(points, ref, method=cv2.LMEDS)
        x, y = points.T
        design = np.stack([np.c_[x,-y,np.ones_like(x),np.zeros_like(x)],
                           np.c_[y,x,np.zeros_like(x),np.ones_like(x)]], axis=1)
        params = np.linalg.lstsq(design.reshape(-1,4), ref.ravel(), rcond=None)[0]
        direct = design @ params
        projected = cv2.transform(points[None,...], robust)[0]
        yield float(np.max(np.linalg.norm(direct - projected, axis=1)))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fetch", action="store_true")
    parser.add_argument("--origin", default="http://127.0.0.1:3000",
                        help="Running local server. Set RENTAK_TEST_USERNAME and RENTAK_TEST_PASSWORD for a prepared test account.")
    parser.add_argument("--folder", type=Path, default=Path(".rentak/eval/alignment"))
    parser.add_argument("--model-dir", type=Path, default=Path(".rentak/native"))
    parser.add_argument("--face-scale", type=float, choices=[1.0,0.5], default=1.0)
    args = parser.parse_args()
    if args.fetch:
        prepare(args.folder)
    refs = json.loads((args.folder / "refs.json").read_text(encoding="utf-8"))
    tokens = json.loads((args.model_dir / "tokens.json").read_text(encoding="utf-8"))
    reader = Reader(args.model_dir, "cpu", 4)
    errors = dict.fromkeys(("thumbnail","compact","original"), 0)
    pixels = frames = ref_words = attempted = legacy_words = legacy_errors = 0
    held = {}
    legacy_held = {}
    widths = []
    rotations = []
    pixel_errors = dict.fromkeys(("thumbnail","compact"),0)
    transform_errors = []
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        page = browser.new_page()
        sign_in_test_account(page.context, args.origin)
        page.goto(args.origin + "/sentence.html")
        page.evaluate("async()=>{const m=await import('./sentence-camera.js');window.auditTracker=await m.prepareTracker();}")
        for key in IDS:
            result = page.evaluate(CAPTURE, {"images":list(video_frames(args.folder / (key + ".mp4"))),
                                             "faceScale":args.face_scale})
            attempted += len(result["landmarks"])
            widths.extend(result["addedWidths"])
            rotations.append(result["maxAddedRotation"])
            transform_errors.extend(transform_differences(result["landmarks"], result["ref"]))
            ref = normalize_words(refs[key])
            if "legacyHold" in result:
                legacy_held[key] = result["legacyHold"]
            else:
                old = np.frombuffer(base64.b64decode(result["legacy"]),np.uint8).reshape(-1,88,88)
                logits, _ = reader.run(old)
                legacy_errors += word_errors(ref, words(logits,tokens))
                legacy_words += len(ref)
            if "hold" in result:
                held[key] = result["hold"]
                continue
            arrays = {name: np.frombuffer(base64.b64decode(result[name]),np.uint8).reshape(-1,88,88)
                      for name in errors}
            ref_words += len(ref)
            for name, array in arrays.items():
                scores, _ = reader.run(array)
                errors[name] += word_errors(ref, words(scores, tokens))
                if name in pixel_errors:
                    pixel_errors[name] += int(np.abs(array.astype(np.int16) - arrays["original"]).sum())
            pixels += arrays["original"].size
            frames += len(arrays["original"])
        browser.close()
    print(json.dumps({
        "clips":len(IDS),"face_scale":args.face_scale,"frames":frames,"reference_words":ref_words,"greedy_word_errors":errors,
        "legacy_reference_words":legacy_words,"legacy_word_errors":legacy_errors,"legacy_held":legacy_held,
        "mean_pixel_errors_vs_full_native":{k:round(v/pixels,4) if pixels else None for k,v in pixel_errors.items()},
        "attempted_frames":attempted,"tracked_frames":len(transform_errors),"source_size_recovered":len(widths),"held":held,
        "added_source_patch_px_min_median":[round(min(widths),2),round(float(np.median(widths)),2)] if widths else None,
        "max_adjacent_detected_eye_angle_change_on_added_frames_deg":round(max(rotations),2),
        "frames_robust_vs_lstsq_displacement_above_1px":sum(e>1 for e in transform_errors),
        "max_robust_vs_lstsq_displacement_px":round(max(transform_errors),4) if transform_errors else None,
    }, indent=2))


if __name__ == "__main__":
    main()
