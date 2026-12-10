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
        self.attention = None
        self.final_grid = None
        if self.cached and (directory / "attention.onnx").is_file():
            try:
                from attention_decoder import AttentionDecoder
                self.attention = AttentionDecoder(directory, threads=threads)
            except Exception:
                # Incompatible or incomplete optional weights must not disable native CTC.
                print("The optional visual attention decoder could not be loaded.", file=sys.stderr)
        if self.cached:
            self.model = IncrementalVSR(path, opts, with_encoder=self.attention is not None)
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
                     "threads": threads, "featureCache": self.cached, "version": ort.__version__,
                     "attention": self.attention is not None}

    def run(self, crops, sequence=None, attention=False):
        start = perf_counter()
        self.final_grid = None
        if self.cached:
            scores = self.model.run(crops, sequence, keep_encoder=attention and self.attention is not None)
            detail = self.model.last_stats
        else:
            scores = self.model.run(["log_probs"], {"video": normalized_video(crops)})[0]
            detail = {}
        ms = (perf_counter() - start) * 1000
        scores = np.asarray(scores, dtype="<f4").reshape(len(crops), VOCAB)
        if not np.isfinite(scores).all():
            raise ValueError("Nonfinite reader output")
        if attention and self.attention is not None:
            self.final_grid = scores
        return scores, {**detail, "modelMs": round(ms, 3)}

    def rescore(self, candidates):
        # Node sends this immediately after the matching decode, under the same
        # exclusive request. Consume the features before servicing another turn.
        memory, grid = self.model.encoder_output, self.final_grid
        self.model.encoder_output = None
        self.final_grid = None
        if memory is None or grid is None or self.attention is None:
            raise ValueError("No matching encoder output for attention decoding.")
        return self.attention.propose(memory, grid, candidates)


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
        if meta_len > 1024 or data_len > 300 * 7744:
            raise ValueError("Invalid inference packet")
        request = json.loads(source.read(meta_len))
        data = source.read(data_len)
        if len(data) != data_len:
            return
        if request.get("op") == "rescore":
            if data_len > 65536:
                raise ValueError("Candidate list exceeds the window limit.")
            try:
                candidate = reader.rescore(json.loads(data))
            except Exception:
                # The caller still has the CTC grid and can finish this reading.
                candidate = None
                print("Attention rescoring unavailable for this window.", file=sys.stderr)
            send({"candidate": candidate})
            continue
        if data_len < 2 * 7744 or data_len % 7744:
            raise ValueError("Invalid mouth crop dimensions.")
        crops = np.frombuffer(data, np.uint8).reshape(-1, 88, 88)
        output, stats = reader.run(crops, request.get("sequence"), request.get("attention") is True)
        send(stats, output.tobytes())
        del data, crops, output


if __name__ == "__main__":
    main()
