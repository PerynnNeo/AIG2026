"""Rentak's persistent local inference worker. Only framed binary stdin/stdout are used."""

import argparse
import hashlib
import json
from pathlib import Path
import struct
import sys
from time import perf_counter

import numpy as np
import onnxruntime as ort

# Python isolated mode omits the script's own directory from sys.path.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from cached_vsr import IncrementalVSR, MODEL_SHA256, normalized_video


VOCAB = 5049
TOKEN_SHA256 = "97f0f20cfebadaf51f7cdb9e7a26835fa0fbd6a956701434e899a4f9934d979c"


def verify(path, digest):
    with path.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
            raise ValueError("Native reader file failed its integrity check.")


def options(threads):
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = threads
    opts.inter_op_num_threads = 1
    opts.add_session_config_entry("session.intra_op.allow_spinning", "0")
    opts.add_session_config_entry("session.inter_op.allow_spinning", "0")
    opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    opts.log_severity_level = 3
    return opts


class Reader:
    def __init__(self, directory, provider="cached-cpu", threads=4):
        path = directory / "lipread_ctc.int8.onnx"
        verify(directory / "tokens.json", TOKEN_SHA256)
        opts = options(threads)
        self.cached = provider == "cached-cpu"
        if self.cached:
            self.model = IncrementalVSR(path, opts)  # Validates model before partitioning.
        else:
            verify(path, MODEL_SHA256)
            providers = ["CPUExecutionProvider"]
            if provider == "directml":
                if "DmlExecutionProvider" not in ort.get_available_providers():
                    raise ValueError("DirectML unavailable")
                opts.enable_mem_pattern = False
                providers.insert(0, ("DmlExecutionProvider", {"performance_preference": "high_performance"}))
            self.model = ort.InferenceSession(str(path), sess_options=opts, providers=providers)
            if self.model.get_providers()[0] != ("DmlExecutionProvider" if provider == "directml" else "CPUExecutionProvider"):
                raise ValueError("Requested provider could not initialize")
        self.info = {"backend": "native", "provider": "DirectML + CPU" if provider == "directml" else "ONNX Runtime CPU",
                     "threads": threads, "featureCache": self.cached, "version": ort.__version__}

    def run(self, crops, sequence=None):
        start = perf_counter()
        if self.cached:
            scores = self.model.run(crops, sequence)
            detail = self.model.last_stats
        else:
            scores = self.model.run(["log_probs"], {"video": normalized_video(crops)})[0]
            detail = {}
        ms = (perf_counter() - start) * 1000
        scores = np.asarray(scores, dtype="<f4").reshape(len(crops), VOCAB)
        if not np.isfinite(scores).all():
            raise ValueError("Nonfinite reader output")
        return scores, {**detail, "modelMs": round(ms, 3)}


def send(meta, payload=b""):
    data = json.dumps(meta, separators=(",", ":")).encode()
    out = sys.stdout.buffer
    out.write(struct.pack("<II", len(data), len(payload)))
    out.write(data)
    out.write(payload)
    out.flush()


def main():
    args = argparse.ArgumentParser()
    args.add_argument("directory", type=Path)
    args.add_argument("--provider", choices=["cached-cpu", "cpu", "directml"], default="cached-cpu")
    args.add_argument("--threads", type=int, choices=range(1, 9), default=4)
    config = args.parse_args()
    reader = Reader(config.directory, config.provider, config.threads)
    send(reader.info)
    source = sys.stdin.buffer
    while header := source.read(8):
        meta_len, data_len = struct.unpack("<II", header)
        if meta_len > 1024 or not 2 * 7744 <= data_len <= 300 * 7744 or data_len % 7744:
            raise ValueError("Invalid inference packet")
        request = json.loads(source.read(meta_len))
        data = source.read(data_len)
        if len(data) != data_len:
            return
        crops = np.frombuffer(data, np.uint8).reshape(-1, 88, 88)
        output, stats = reader.run(crops, request.get("sequence"))
        send(stats, output.tobytes())
        del data, crops, output


if __name__ == "__main__":
    main()
