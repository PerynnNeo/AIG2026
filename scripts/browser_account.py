"""Establish a Rentak session in the same browser context as a local UI check."""
import os
import secrets
from urllib.parse import urlsplit


def loopback_origin(url):
    parts = urlsplit(url)
    if (parts.scheme not in ("http", "https") or parts.hostname not in ("localhost", "127.0.0.1", "::1")
            or parts.username is not None or parts.password is not None or "\\" in url):
        raise ValueError("Browser account checks require a loopback Rentak URL.")
    host = "[::1]" if parts.hostname == "::1" else parts.hostname
    return f"{parts.scheme}://{host}" + (f":{parts.port}" if parts.port is not None else "")


def _post(context, origin, path, data, account_id=None):
    headers = {"Origin": origin}
    if account_id:
        headers["X-Rentak-Account"] = account_id
    response = context.request.post(f"{origin}/api/account/{path}", data=data, headers=headers, max_redirects=0)
    if not response.ok:
        raise RuntimeError(f"Rentak account {path} returned HTTP {response.status}.")
    return response.json()["account"]


def prepare_disposable_account(context, url):
    """Use only with a freshly launched server backed by a temporary state directory."""
    origin = loopback_origin(url)
    credentials = {"username": f"Browser check {secrets.token_hex(4)}", "password": secrets.token_urlsafe(24)}
    account = _post(context, origin, "register", credentials)
    account = _post(context, origin, "typing", {}, account_id=account["id"])
    if not account["completed"]:
        raise RuntimeError("The temporary account did not complete setup.")


def sign_in_test_account(context, url):
    """Existing-server checks use an explicitly supplied, already prepared test account."""
    origin = loopback_origin(url)
    name = os.environ.get("RENTAK_TEST_USERNAME")
    password = os.environ.get("RENTAK_TEST_PASSWORD")
    if not name or not password:
        raise RuntimeError("Set RENTAK_TEST_USERNAME and RENTAK_TEST_PASSWORD for a prepared local test account.")
    account = _post(context, origin, "login", {"username": name, "password": password})
    if not account["completed"]:
        raise RuntimeError("Complete onboarding for the supplied test account before running this check.")
