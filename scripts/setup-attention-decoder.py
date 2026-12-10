"""Install the optional trained decoder with .rentak/native/venv's Python (research weights)."""

import argparse
from contextlib import ExitStack
import hashlib
from math import prod
from pathlib import Path
import struct
import tempfile
from urllib.request import Request, urlopen
import zipfile

from attention_decoder import GRAPH, WEIGHTS, WEIGHT_SHA256, build_attention_graph, weight_specs


DIRECTORY = Path(__file__).resolve().parents[1] / ".rentak/native"
# Amanvir's mirror named by the publisher of the pinned Rentak CTC model.
REVISION = "c0b413f56b164565865a63f00774ee55a9738cc5"
SOURCE = f"https://huggingface.co/Amanvir/LRS3_V_WER19.1/resolve/{REVISION}/model.pth"
SIZE = 1_001_908_942
# The contiguous range around storages 604–764 and the archive's central directory.
BODY = (708_836_368, 969_252_068, "22c5b0dff637faf87ffad844e6aed5bdcfca49b4447334d1589254087e4432b1")
FOOTER = (1_001_777_870, SIZE, "6992cbe9c750cd5052618d904d254720cdfe4d62820f4503a192e201b2f69cde")


def verify(file, expected):
    with file.open("rb") as src:
        if hashlib.file_digest(src, "sha256").hexdigest() != expected:
            raise ValueError("The pinned attention checkpoint failed an integrity check.")


def stage_range(spec, dest, local):
    start, end, digest = spec
    with ExitStack() as resources:
        if local:
            source = resources.enter_context(local.open("rb"))
            source.seek(start)
        else:
            url = SOURCE + f"?decoder-range={start}-{end-1}"
            req = Request(url, headers={"Range": f"bytes={start}-{end-1}"})
            source = resources.enter_context(urlopen(req, timeout=90))
            if source.status != 206 or source.headers.get("Content-Range") != f"bytes {start}-{end-1}/{SIZE}":
                raise ValueError("The model host did not return the requested bytes.")
        out = resources.enter_context(dest.open("wb"))
        remaining = end-start
        while remaining:
            chunk = source.read(min(1024 * 1024, remaining))
            if not chunk:
                raise ValueError("The model download ended early.")
            out.write(chunk)
            remaining -= len(chunk)
    verify(dest, digest)


def extract_weights(body, footer, target):
    # Only unpack known numeric tensors. Never deserialize the checkpoint's data.pkl.
    verify(body, BODY[2])
    verify(footer, FOOTER[2])
    with zipfile.ZipFile(footer) as index, body.open("rb") as data, target.open("wb") as out:
        for storage, (_, shape) in enumerate(weight_specs(), start=604):
            name = f"model_avg_15_60-75/data/{storage}"
            info = index.getinfo(name)
            if info.compress_type != zipfile.ZIP_STORED or info.file_size != prod(shape)*4:
                raise ValueError("Unexpected trained decoder tensor size.")
            data.seek(info.header_offset + FOOTER[0] - BODY[0])
            header = data.read(30)
            name_len, extra_len = struct.unpack_from("<HH", header, 26)
            if header[:4] != b"PK\x03\x04" or data.read(name_len).decode("ascii") != name:
                raise ValueError("Unexpected archive tensor location.")
            data.seek(extra_len, 1)
            tensor = data.read(info.file_size)
            if len(tensor) != info.file_size:
                raise ValueError("Incomplete trained decoder tensor.")
            out.write(tensor)
    verify(target, WEIGHT_SHA256)


def install(local):
    DIRECTORY.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=DIRECTORY) as work:
        work = Path(work)
        try:
            verify(DIRECTORY/WEIGHTS, WEIGHT_SHA256)
        except (FileNotFoundError, ValueError):
            stage_range(BODY, work/"weights.part", local)
            stage_range(FOOTER, work/"index.part", local)
            extract_weights(work/"weights.part", work/"index.part", work/WEIGHTS)
            (work/WEIGHTS).replace(DIRECTORY/WEIGHTS)
        (work/GRAPH).write_bytes(build_attention_graph().SerializeToString())
        (work/GRAPH).replace(DIRECTORY/GRAPH)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--download", action="store_true", help="Retrieve the pinned 261 MB range for noncommercial research")
    source.add_argument("--checkpoint", type=Path, help="Use a local copy of the exact original model.pth")
    args = parser.parse_args()
    install(args.checkpoint)
    print("Trained visual attention decoder installed in .rentak/native.")
