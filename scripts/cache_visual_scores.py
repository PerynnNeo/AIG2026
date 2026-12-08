"""Cache one visual-only forward pass per held-out clip for paired decoder comparisons."""
import argparse
import hashlib
import json
from pathlib import Path
from time import perf_counter

import numpy as np
import onnxruntime as ort

MODEL_SHA = "da02d72ee472eb3d7d50f7dd309bfe81973acb4cac8bb770dd86aa97872f195b"


def cache_scores(folder, model):
    with model.open("rb") as model_file:
        digest = hashlib.file_digest(model_file, "sha256").hexdigest()
    if digest != MODEL_SHA:
        raise ValueError("The model digest differs from the pinned reader.")
    manifest = json.loads((folder/"manifest.json").read_text(encoding="utf-8"))
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 2
    opts.inter_op_num_threads = 1
    started = perf_counter()
    session = ort.InferenceSession(str(model), sess_options=opts, providers=["CPUExecutionProvider"])
    load_ms = (perf_counter()-started)*1000
    # JS evaluates each scalar in double precision before storing it as Float32.
    lookup = ((np.arange(256, dtype=np.float64)/255 - .421)/.165).astype(np.float32)
    rows = []
    for clip in manifest["clips"]:
        shape = (1,1,clip["frames"],88,88)
        raw = np.fromfile(folder/clip["file"],dtype=np.uint8).reshape(shape)
        norm = lookup[raw]
        started = perf_counter()
        (scores,) = session.run(["log_probs"],{"video":norm})
        elapsed = (perf_counter()-started)*1000
        if scores.size != clip["frames"]*5049 or not np.isfinite(scores).all():
            raise ValueError("Unexpected decoder grid.")
        target = "clip-"+clip["id"]+".f32"
        scores.astype("<f4",copy=False).tofile(folder/target)
        rows.append({"id":clip["id"],"file":target,"inferenceMs":elapsed})
        print(f'{len(rows)}/{len(manifest["clips"])} ID {clip["id"]}, {elapsed:.0f} ms',flush=True)
    (folder/"scores.json").write_text(json.dumps({"modelSha256":MODEL_SHA,"loadMs":load_ms,
        "runtime":"ONNX Runtime "+ort.__version__,"provider":"CPUExecutionProvider",
        "intraOpThreads":2,"interOpThreads":1,"clips":rows},indent=2),encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--clips",type=Path,default=Path(".rentak/eval/lrs3"))
    parser.add_argument("--model",type=Path,default=Path(".rentak/native/lipread_ctc.int8.onnx"))
    args = parser.parse_args()
    cache_scores(args.clips,args.model)
