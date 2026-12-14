"""Publish and inspect signed Production updates over a single SSH connection."""

import argparse
import base64
import hashlib
import json
import mimetypes
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import zipfile
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from uuid import UUID, uuid4

from server.releases import URL, encode

HERE = Path(__file__).resolve().parent
HOST = "xikai@nas.home.xikai.site"
REMOTE = "/vol1/1000/t3code-ota"


def run(*args, data=None):
    return subprocess.check_output(args, input=data)


def verify(entry, tmp):
    public = tmp / "signing.pub"
    public.write_bytes(
        run("openssl", "x509", "-in", HERE / "signing.pem", "-pubkey", "-noout")
    )
    sig = tmp / "signature"
    sig.write_bytes(base64.b64decode(entry["signature"], validate=True))
    run(
        "openssl",
        "dgst",
        "-sha256",
        "-verify",
        public,
        "-signature",
        sig,
        data=encode(entry["manifest"]),
    )


def sign(manifest, tmp):
    key = Path.home() / ".local/share/t3code-ota/signing.sops.yaml"
    if not key.is_file():
        raise SystemExit(f"Missing OTA signing identity: {key}")
    manifest["id"] = str(uuid4())
    manifest["createdAt"] = (
        datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    )
    body = tmp / "manifest.json"
    body.write_bytes(encode(manifest))
    signature = run(
        "openssl",
        "dgst",
        "-sha256",
        "-sign",
        "/dev/stdin",
        body,
        data=run("sops", "decrypt", "--extract", '["privateKey"]', key),
    )
    entry = {"manifest": manifest, "signature": base64.b64encode(signature).decode()}
    verify(entry, tmp)
    return entry


def from_apk(apk, tools, code, notes, stage):
    if not 5 <= code <= 2100000000 or not 0 < len(notes.strip()) <= 1000:
        raise ValueError(
            "Expected a new Production build and 1-1000 characters of notes"
        )
    with apk.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    (stage / "apk").mkdir()
    path = stage / "apk" / (digest + ".apk")
    shutil.copyfile(apk, path)
    certs = run(tools / "apksigner", "verify", "--print-certs", path).decode()
    if re.findall(r"certificate SHA-256 digest: ([0-9a-f]+)", certs) != [
        "3b5fa720d238280f53af5a77682a1636720d7b732ee6b449dc35ce7efec095ed"
    ]:
        raise ValueError("Unexpected APK signer")
    info = run(tools / "aapt2", "dump", "badging", path).decode()
    package = "com.t3tools.t3code"
    if (
        f"package: name='{package}' versionCode='{code}'" not in info
        or "native-code: 'arm64-v8a'" not in info.splitlines()
        or "application-debuggable" in info
        or "android.permission.REQUEST_INSTALL_PACKAGES" not in info
    ):
        raise ValueError("Invalid Production APK")
    with zipfile.ZipFile(path) as archive:
        config = json.loads(archive.read("assets/app.config"))
        runtime = archive.read("assets/fingerprint").decode()
    if (
        config["updates"]["url"] != URL + "/manifest"
        or config["extra"]["appVariant"] != "production"
        or config["android"]["versionCode"] != code
        or f"versionName='{config['version']}'" not in info
        or not re.fullmatch("[0-9a-f]{40}", runtime)
    ):
        raise ValueError("Invalid APK version or OTA configuration")
    return {
        "kind": "android-apk",
        "packageName": package,
        "versionCode": code,
        "versionName": config["version"],
        "runtimeVersion": runtime,
        "notes": notes.strip(),
        "size": path.stat().st_size,
        "sha256": digest,
    }


def from_export(work, stage):
    export = work / "export"
    files = json.loads((export / "metadata.json").read_bytes())["fileMetadata"][
        "android"
    ]
    config = json.loads((work / "config.json").read_bytes())
    if (
        config["updates"]["enabled"] is not True
        or config["updates"]["requestHeaders"] != {"expo-channel-name": "production"}
        or config["updates"]["url"] != URL + "/manifest"
        or config["extra"]["appVariant"] != "production"
        or config["android"]["package"] != "com.t3tools.t3code"
    ):
        raise SystemExit("Unexpected Production configuration")
    runtime = (work / "fingerprint").read_text()
    if runtime != json.loads((work / "runtime.json").read_bytes())["runtimeVersion"]:
        raise SystemExit("Runtime differs from the Production APK")
    (stage / "assets").mkdir()

    def asset(path, ext, launch=False):
        source = (export / path).resolve()
        if not source.is_relative_to(export.resolve()) or not re.fullmatch(
            r"[a-zA-Z0-9]+", ext
        ):
            raise ValueError("Unexpected asset path or extension")
        if not launch and not re.fullmatch("[0-9a-f]{32}", source.name):
            raise ValueError("Unexpected Metro asset key")
        with source.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").digest()
        name = digest.hex() + "." + ext
        shutil.copyfile(source, stage / "assets" / name)
        return {
            "url": URL + "/assets/" + name,
            "key": digest.hex() if launch else source.name,
            "hash": base64.urlsafe_b64encode(digest).decode().rstrip("="),
            "fileExtension": "." + ext,
            "contentType": "application/javascript"
            if launch
            else mimetypes.guess_type(name)[0] or "application/octet-stream",
        }

    return {
        "runtimeVersion": runtime,
        "launchAsset": asset(files["bundle"], "bundle", True),
        "assets": [asset(item["path"], item["ext"]) for item in files["assets"]],
        "metadata": {"channel": "production"},
        "extra": {
            "expoClient": config,
            "eas": {"projectId": config["extra"]["eas"]["projectId"]},
        },
    }


@contextmanager
def connection(tmp):
    socket = os.getenv("T3_OTA_SSH_SOCKET")
    ssh = [
        "ssh",
        "-F",
        "/dev/null",
        "-4",
        "-T",
        "-S",
        socket or str(tmp / "ssh"),
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        f"UserKnownHostsFile={HERE}/known_hosts",
        "-o",
        "UpdateHostKeys=no",
        "-o",
        "ClearAllForwardings=yes",
        "-o",
        "ForwardAgent=no",
        "-o",
        "ConnectTimeout=10",
    ]
    if not socket:
        subprocess.run([*ssh, "-MNf", "-o", "ControlPersist=120", HOST], check=True)
    try:
        yield [*ssh, "-o", "BatchMode=yes", "-o", "ProxyCommand=false"]
    finally:
        if not socket:
            subprocess.run(
                [*ssh, "-O", "exit", HOST], check=False, stderr=subprocess.DEVNULL
            )


def rollback(entries, target):
    if not entries:
        raise SystemExit("No releases")
    current = entries[0]["manifest"]
    for entry in entries[1:]:
        item = entry["manifest"]
        if item["runtimeVersion"] != current["runtimeVersion"]:
            continue
        if target and item["id"] != str(target):
            continue
        result = item.copy()
        result["metadata"] = {"channel": "production", "rollbackOf": item["id"]}
        return result
    raise SystemExit("No matching previous release for the current Android runtime")


def publish(ssh, entry, stage, previous):
    manifest = entry["manifest"]
    identifier = str(UUID(manifest["id"]))
    dest = f"{REMOTE}/incoming/{identifier}"
    # rsync links unchanged content from the immutable, hash-addressed asset pool.
    (stage / "release.json").write_bytes(encode(entry))
    try:
        subprocess.run(
            [
                "rsync",
                "-r",
                "--size-only",
                "--chmod=Du=rwx,Dgo=,Fu=rw,Fgo=",
                f"--link-dest={REMOTE}/data",
                "--stats",
                "-e",
                shlex.join(ssh),
                f"{stage}/",
                f"{HOST}:{dest}/",
            ],
            check=True,
        )
        run(
            *ssh,
            HOST,
            f"cd {REMOTE} && python3 -B server/releases.py {identifier} {previous}",
        )
    except BaseException:
        subprocess.run([*ssh, HOST, f"rm -rf -- {dest}"], check=False)
        raise
    print("Published", manifest["id"], manifest["runtimeVersion"])


def main():
    parser = argparse.ArgumentParser(
        prog="t3code-ota", description="Android Production OTA on nas.home.xikai.site"
    )
    commands = parser.add_subparsers(dest="action", required=True)
    apk = commands.add_parser(
        "publish-apk", help="Internal step of t3code-android --publish-apk"
    )
    apk.add_argument("apk", type=Path)
    apk.add_argument("tools", type=Path)
    apk.add_argument("code", type=int)
    apk.add_argument("notes")
    commands.add_parser("status", help="Show the latest signed release")
    commands.add_parser("history", help="Show the last 10 signed releases")
    commands.add_parser(
        "publish", help="Build and sign the Android export"
    ).add_argument("work", type=Path, help=argparse.SUPPRESS)
    commands.add_parser(
        "rollback", help="Re-sign a previous compatible release"
    ).add_argument("id", type=UUID, nargs="?")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="t3-ota-", dir="/tmp") as directory:
        tmp = Path(directory)
        stage = tmp / "upload"
        stage.mkdir()
        if args.action == "publish":
            manifest = from_export(args.work, stage)
        if args.action == "publish-apk":
            manifest = from_apk(args.apk, args.tools, args.code, args.notes, stage)
        with connection(tmp) as ssh:
            if args.action in ("publish-apk", "status"):
                current = json.loads(
                    run(
                        *ssh,
                        HOST,
                        f"cd {REMOTE} && if test -f data/apk.json; then cat data/apk.json; else echo null; fi",
                    )
                )
                previous = "empty"
                if current:
                    verify(current, tmp)
                    item = current["manifest"]
                    previous = str(UUID(item["id"]))
                    print(
                        "APK",
                        item["versionName"],
                        "build",
                        item["versionCode"],
                        item["sha256"],
                    )
                    if (
                        args.action == "publish-apk"
                        and item["versionCode"] >= args.code
                    ):
                        raise ValueError("Increase --build-number before publishing")
                if args.action == "publish-apk":
                    publish(ssh, sign(manifest, tmp), stage, previous)
                    print(URL + "/download")
                    return
            entries = json.loads(
                run(
                    *ssh,
                    HOST,
                    f"cd {REMOTE} && if test -f data/history.json; then cat data/history.json; else echo '[]'; fi",
                )
            )
            for entry in entries:
                verify(entry, tmp)
            if args.action in ("status", "history"):
                if not entries:
                    print("No releases")
                for entry in entries[:1] if args.action == "status" else entries:
                    item = entry["manifest"]
                    print(
                        item["createdAt"],
                        item["id"],
                        item["runtimeVersion"],
                        item["metadata"].get("rollbackOf", ""),
                    )
                return
            if args.action == "rollback":
                manifest = rollback(entries, args.id)
            previous = str(UUID(entries[0]["manifest"]["id"])) if entries else "empty"
            publish(ssh, sign(manifest, tmp), stage, previous)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(f"OTA failed: {error}")
