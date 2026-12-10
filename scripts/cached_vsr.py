"""Incremental visual frontend for Rentak's pinned, bidirectional CTC model.

Only the ResNet output for identical five-frame neighborhoods is reusable.
Both padded clip boundaries are part of the key. The global quantizer, full
Conformer and CTC head run anew on every current window. CPU ONNX Runtime
preserves the original weights. Inputs and cached features stay in RAM.
"""

import hashlib
from pathlib import Path
from time import perf_counter

import numpy as np


MODEL_SHA256 = "da02d72ee472eb3d7d50f7dd309bfe81973acb4cac8bb770dd86aa97872f195b"
CUT = "/encoder/frontend/Reshape_1_output_0"
ENCODER = "/encoder/after_norm/LayerNormalization_output_0"
RADIUS = 2
FEATURES = 512
MAX_FRAMES = 300
# Browser arithmetic uses double precision until assignment to Float32Array.
NORMALIZE = ((np.arange(256, dtype=np.float64) / 255.0 - 0.421) / 0.165).astype(np.float32)


def normalized_video(crops):
    return NORMALIZE[crops][None, None, ...]


def context_keys(crops):
    """A None denotes real model zero-padding, distinguishable from any crop."""
    padding = [None] * RADIUS
    hashes = padding + [hashlib.blake2b(frame, digest_size=16).digest() for frame in crops] + padding
    return [tuple(hashes[i:i + 2 * RADIUS + 1]) for i in range(len(crops))]


def missing_ranges(missing):
    """Merge nearby runs when evaluating the union costs at most two halos."""
    if not missing:
        return
    first = previous = missing[0]
    for index in missing[1:]:
        if index - previous > 2 * RADIUS + 1:
            yield first, previous + 1
            first = index
        previous = index
    yield first, previous + 1


def extract_part(model, inputs, outputs):
    """Retain only the ancestors of the outputs up to the supplied cut."""
    from onnx import helper

    available = {item.name for item in inputs}
    required = {item.name for item in outputs}
    kept = []
    for node in reversed(model.graph.node):
        if required.intersection(node.output):
            kept.append(node)
            required.difference_update(node.output)
            required.update(name for name in node.input if name and name not in available)
    constants = [v for v in model.graph.initializer if v.name in required]
    unknown = required - available - {v.name for v in constants}
    if unknown:
        raise ValueError("Graph cut has additional required inputs: " + ", ".join(sorted(unknown)))
    graph = helper.make_graph(list(reversed(kept)), "Rentak visual reader partition",
                              inputs, outputs, initializer=constants)
    return helper.make_model(graph, ir_version=model.ir_version, opset_imports=list(model.opset_import))


def split_sessions(model_path, session_options, with_encoder=False):
    import onnx
    import onnxruntime as ort

    with Path(model_path).open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != MODEL_SHA256:
            raise ValueError("Feature caching requires the verified Rentak visual reader revision.")
        stream.seek(0)
        model = onnx.load_model_from_string(stream.read())
    features = onnx.helper.make_tensor_value_info(CUT, onnx.TensorProto.FLOAT, [1, "T", FEATURES])
    def make_session(inputs, outputs):
        part = extract_part(model, inputs, outputs)
        return ort.InferenceSession(part.SerializeToString(), sess_options=session_options,
                                    providers=["CPUExecutionProvider"])
    front = make_session(list(model.graph.input), [features])
    outputs = list(model.graph.output)
    if with_encoder:
        outputs.append(onnx.helper.make_tensor_value_info(ENCODER, onnx.TensorProto.FLOAT, [1, "T", 768]))
    suffix = make_session([features], outputs)
    return front, suffix


class IncrementalVSR:
    """Serial reader. Cache only the immediately previous window of one session."""

    def __init__(self, model_path, session_options=None, with_encoder=False):
        self.front, self.suffix = split_sessions(model_path, session_options, with_encoder)
        self.clear()

    def clear(self):
        self._session_key = None
        self._previous = {}
        self.last_stats = {}
        self.encoder_output = None

    def run(self, crops, session_key=None, keep_encoder=False):
        if crops.dtype != np.uint8 or crops.ndim != 3 or crops.shape[1:] != (88, 88):
            raise ValueError("Expected contiguous grayscale uint8 crops shaped [T,88,88].")
        if not 1 <= len(crops) <= MAX_FRAMES:
            raise ValueError("The reader accepts 1 to 300 frames per window.")
        started = perf_counter()
        crops = np.ascontiguousarray(crops)
        cacheable = isinstance(session_key, str) and 0 < len(session_key) <= 128
        previous = self._previous if cacheable and self._session_key == session_key else {}
        # Drop prior session state, including after a failed model evaluation.
        self.clear()
        keys = context_keys(crops) if cacheable else []
        features = np.empty((len(crops), FEATURES), dtype=np.float32)
        missing = []
        for i in range(len(crops)):
            hit = previous.get(keys[i]) if cacheable else None
            if hit is None:
                missing.append(i)
            else:
                features[i] = hit

        evaluated = 0
        retained = len(crops)
        for start, end in missing_ranges(missing):
            left, right = max(0, start - RADIUS), min(len(crops), end + RADIUS)
            patch = self.front.run([CUT], {"video": normalized_video(crops[left:right])})[0][0]
            features[start:end] = patch[start-left:end-left]
            evaluated += right - left
            retained -= end - start
        after_front = perf_counter()
        outputs = self.suffix.run(["log_probs", ENCODER] if keep_encoder else ["log_probs"],
                                  {CUT: features[None, ...]})
        scores = outputs[0]
        if keep_encoder:
            self.encoder_output = outputs[1]
        if cacheable:
            self._session_key = session_key
            self._previous = dict(zip(keys, features))
        self.last_stats = {
            "frames": len(crops), "reusedFrames": retained,
            "evaluatedFrontFrames": evaluated,
            "frontMs": round((after_front - started) * 1000, 2),
            "encoderMs": round((perf_counter() - after_front) * 1000, 2),
        }
        return scores
