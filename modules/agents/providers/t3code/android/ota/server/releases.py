"""Activate signed Android releases over SSH. The HTTP service has read-only mounts."""

import base64
import fcntl
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from uuid import UUID

URL = "https://nas.home.xikai.site:9443"
ASSET = r"[0-9a-f]{64}\.[a-zA-Z0-9]+"


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def history(root):
    index = root / "history.json"
    return json.loads(index.read_bytes()) if index.exists() else []


def assets(manifest):
    for asset in [manifest["launchAsset"], *manifest["assets"]]:
        name = asset["url"].removeprefix(URL + "/assets/")
        if not re.fullmatch(ASSET, name) or asset["url"] != URL + "/assets/" + name:
            raise ValueError("Invalid asset URL")
        digest = bytes.fromhex(name.split(".")[0])
        if base64.urlsafe_b64encode(digest).decode().rstrip("=") != asset["hash"]:
            raise ValueError("Invalid asset hash")
        yield name


def activate(root, stage, previous):
    data = root / "data"
    releases = history(data)
    head = releases[0]["manifest"] if releases else None
    if (head["id"] if head else "empty") != previous:
        raise ValueError("Another release was published. Retry against the new state.")
    entry = json.loads((stage / "release.json").read_bytes())
    manifest = entry["manifest"]
    if manifest["id"] != stage.name or (
        head and manifest["createdAt"] <= head["createdAt"]
    ):
        raise ValueError("Expected a new release with a later timestamp")
    signature = stage / "signature"
    signature.write_bytes(base64.b64decode(entry["signature"], validate=True))
    subprocess.run(
        [
            "openssl",
            "dgst",
            "-sha256",
            "-verify",
            root / "signing.pub",
            "-signature",
            signature,
        ],
        input=encode(manifest),
        check=True,
    )
    for name in assets(manifest):
        target = data / "assets" / name
        source = target if target.exists() else stage / "assets" / name
        with source.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != name.split(".")[0]:
                raise ValueError("Corrupt asset: " + name)
        if source != target:
            source.replace(target)
    releases = [entry, *releases[:9]]
    keep = {name for item in releases for name in assets(item["manifest"])}
    index = stage / "history.json"
    index.write_bytes(encode(releases))
    index.replace(data / "history.json")
    for path in (data / "assets").iterdir():
        if re.fullmatch(ASSET, path.name) and path.name not in keep:
            path.unlink()


if __name__ == "__main__":
    os.umask(0o077)
    root = Path.cwd()
    stage = root / "incoming" / str(UUID(sys.argv[1]))
    with (root / "publish.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            activate(root, stage, sys.argv[2])
        finally:
            shutil.rmtree(stage, ignore_errors=True)
