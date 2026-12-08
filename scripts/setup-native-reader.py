"""Install the optional native reader under .rentak/native. Requires Python 3.11+."""
import argparse
import hashlib
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from urllib.request import urlopen
import venv

ROOT = Path(__file__).resolve().parents[1]
DIRECTORY = ROOT / ".rentak/native"
PUBLISHER = "https://huggingface.co/eschmechel/auto-avsr-lrs3-vsr-int8-onnx/resolve/"
REVISION = "9359b251b8d9b8e2d63bada99013bb92eee3b087"
FILES = {
    "lipread_ctc.int8.onnx": (203357712, "da02d72ee472eb3d7d50f7dd309bfe81973acb4cac8bb770dd86aa97872f195b"),
    "tokens.json": (78452, "97f0f20cfebadaf51f7cdb9e7a26835fa0fbd6a956701434e899a4f9934d979c"),
}


def valid(file, size, checksum):
    if not file.is_file() or file.stat().st_size != size:
        return False
    with file.open("rb") as f:
        return hashlib.file_digest(f,"sha256").hexdigest() == checksum


def install_files(source, download):
    DIRECTORY.mkdir(parents=True,exist_ok=True)
    for name,(size,checksum) in FILES.items():
        target = DIRECTORY/name
        if valid(target,size,checksum):
            continue
        if not source and not download:
            raise SystemExit("Provide --files DIRECTORY with the two pinned files, or --download for the publisher's research weights.")
        with tempfile.TemporaryDirectory(dir=DIRECTORY) as temporary:
            part = Path(temporary)/name
            stream = (source/name).open("rb") if source else urlopen(PUBLISHER+REVISION+"/"+name,timeout=60)
            with stream, part.open("wb") as output:
                while buf := stream.read(1024*1024):
                    if output.tell()+len(buf)>size:
                        raise ValueError("File exceeded the expected size: "+name)
                    output.write(buf)
            if not valid(part,size,checksum):
                raise ValueError("File failed the pinned size or integrity check: "+name)
            part.replace(target)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    sources = parser.add_mutually_exclusive_group()
    sources.add_argument("--files",type=Path,help="Directory containing existing lipread_ctc.int8.onnx and tokens.json")
    sources.add_argument("--download",action="store_true",help="Download the pinned noncommercial research weights and vocabulary")
    args = parser.parse_args()
    if sys.version_info < (3,11):
        parser.error("Use Python 3.11 or newer.")
    install_files(args.files,args.download)
    env = DIRECTORY/"venv"
    python = env/("Scripts/python.exe" if sys.platform=="win32" else "bin/python")
    if not python.exists():
        venv.EnvBuilder(with_pip=True).create(env)
    runtime = "onnxruntime-directml" if sys.platform=="win32" else "onnxruntime"
    subprocess.run([python,"-m","pip","--disable-pip-version-check","install","--only-binary=:all:",
                    runtime+"==1.24.4","onnx==1.22.0"],check=True)
    print("Native CPU reader installed. Open Live on this computer's Rentak localhost server.")
