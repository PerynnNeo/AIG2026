"""Fetch a fixed research-evaluation prefix. Only video, row ID, and transcript columns are read."""
import argparse
import json
from pathlib import Path
import re
import struct
import tempfile

import numpy as np
import pyarrow.parquet as pq
import requests

REVISION = "9c28ed4b7c87b720f030b5996ef6e7789d7f4a8a"
SHARD = "data/train-00000-of-00002-6d235766a16b101a.parquet"
URL = "https://huggingface.co/datasets/mattymchen/lrs3-test/resolve/" + REVISION + "/" + SHARD
SIZE = 346630460


def byte_range(start, stop):
    r = requests.get(URL, params={"range_key": f"{start}-{stop}"}, headers={"Range": f"bytes={start}-{stop}"}, timeout=60)
    r.raise_for_status()
    if r.status_code != 206 or r.headers.get("Content-Range") != f"bytes {start}-{stop}/{SIZE}" or len(r.content) != stop-start+1:
        raise RuntimeError("The pinned shard did not return the requested byte range.")
    return r.content


def fetch(count, output, offset=0):
    if not 1 <= count <= 72 or offset < 0 or offset+count>120:
        raise ValueError("Choose 1 to 72 consecutive rows within the first 120.")
    through = offset+count
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output) as tmp:
        shard = Path(tmp)/"evaluation.parquet"
        tail = byte_range(SIZE-65536, SIZE-1)
        footer = struct.unpack("<I", tail[-8:-4])[0]
        if tail[-4:] != b"PAR1" or footer+8 > len(tail):
            raise ValueError("Unexpected Parquet footer.")
        with shard.open("wb") as f:
            f.write(b"PAR1")
            f.seek(SIZE-len(tail)); f.write(tail)
        pf = pq.ParquetFile(shard, memory_map=True)
        group = pf.metadata.row_group(0)
        portions = {}
        for i in range(group.num_columns):
            col = group.column(i)
            name = col.path_in_schema.split(".")[0]
            if name not in {"label","idx","video"}:
                continue
            offsets = [n for n in (col.data_page_offset,col.dictionary_page_offset) if n is not None and n>0]
            portions[name] = (min(offsets), col.total_compressed_size)
        pf.close()
        if set(portions) != {"label","idx","video"} or group.num_rows < through:
            raise ValueError("Unexpected evaluation shard schema.")
        # An mmap allows Arrow to decode a prefix without allocating the rest of the video column.
        # The parquet writer bounded its data pages. Extend the prefix if a requested row spans a page.
        with shard.open("r+b") as f:
            for name in ("label","idx"):
                start, length = portions[name]
                f.seek(start); f.write(byte_range(start,start+length-1))
        start, length = portions["video"]
        fetched = 0
        clips = None
        while fetched < min(length, 128*1024*1024):
            target = min(length, fetched + 8*1024*1024)
            with shard.open("r+b") as f:
                f.seek(start+fetched); f.write(byte_range(start+fetched,start+target-1))
            fetched = target
            pf = pq.ParquetFile(shard, memory_map=True)
            try:
                batch = next(pf.iter_batches(batch_size=through, row_groups=[0], columns=["idx","label","video"], use_threads=False)).slice(offset)
                if batch.num_rows != count:
                    raise ValueError("Incomplete evaluation rows.")
                clips = []
                for i in range(count):
                    nested = batch.column("video")[i].values
                    dims = [len(nested),len(nested[0].values),len(nested[0].values[0].values)]
                    # Unwrap only this sliced take. Arrow child buffers may include subsequent clips.
                    values = nested.flatten().flatten().to_numpy(zero_copy_only=False)
                    frames = np.asarray(values,dtype=np.uint8).reshape(dims)
                    if dims[1:] == [96,96]:
                        frames = frames[:,4:92,4:92]
                    elif dims[1:] != [88,88]:
                        raise ValueError(f"Unexpected mouth dimensions {dims}.")
                    clip_id = str(batch.column("idx")[i].as_py())
                    if not re.fullmatch(r"\d+",clip_id):
                        raise ValueError("Unexpected clip identifier.")
                    filename = "clip-"+clip_id+".u8"
                    (output/filename).write_bytes(frames.tobytes())
                    clips.append({"id":clip_id,"file":filename,"frames":dims[0],"reference":batch.column("label")[i].as_py()})
                break
            except OSError:
                if fetched == length:
                    raise
            finally:
                pf.close()
        if clips is None or len(clips)!=count:
            raise RuntimeError("The bounded video range did not contain the requested rows.")
        (output/"manifest.json").write_text(json.dumps({"dataset":"mattymchen/lrs3-test","revision":REVISION,"shard":SHARD,
            "selection":f"rows {offset} through {through-1}, inclusive, in file order","fps":25,"shape":["T",88,88],"dtype":"uint8",
            "modality":"video of naturally spoken speech, audio excluded","clips":clips},indent=2),encoding="utf-8")
        print(f"{count} real visual-only clips ready in {output}. Video column download: {fetched:,} bytes.")


if __name__ == "__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--count",type=int,default=24)
    parser.add_argument("--offset",type=int,default=0)
    parser.add_argument("--output",type=Path,default=Path(".rentak/eval/lrs3"))
    args=parser.parse_args(); fetch(args.count,args.output,args.offset)
