"""Launch the real Rentak app with an empty, temporary local account store."""
from contextlib import contextmanager
from pathlib import Path
import subprocess
import tempfile

from browser_account import loopback_origin, prepare_disposable_account, sign_in_test_account


ROOT = Path(__file__).resolve().parents[1]
SERVER = """
import {createRentakServer} from './server.mjs';
const server = createRentakServer({stateDir:process.argv[1]});
server.listen(0, '127.0.0.1', () => console.log(server.address().port));
"""


@contextmanager
def temporary_rentak_server():
    with tempfile.TemporaryDirectory(prefix="rentak-qa-") as directory:
        with subprocess.Popen(
            ["node", "--no-warnings", "--input-type=module", "-e", SERVER, directory],
            cwd=ROOT, stdout=subprocess.PIPE, text=True,
        ) as process:
            try:
                port = int(process.stdout.readline())
                yield f"http://127.0.0.1:{port}"
            finally:
                process.terminate()
                process.wait(timeout=10)


@contextmanager
def browser_check_target(url=None):
    """Default to a new server. An explicit loopback URL uses a supplied test account."""
    if url:
        yield loopback_origin(url), sign_in_test_account
    else:
        with temporary_rentak_server() as origin:
            yield origin, prepare_disposable_account
