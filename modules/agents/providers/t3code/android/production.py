"""Rebuild and verify public Android client settings for the pinned T3 release."""

import hashlib
import json
import re
import subprocess
import sys
import zipfile
from pathlib import Path

# Pin the GitHub release asset digest and app signer independently of the Play source stamp.
VERSION = "0.1.14-nightly.20261204.5719"
ASSET = "t3code-android-internal-2.4.1-845.apk"
DIGEST = "edef63eddf985d73cd3e5eab951ea150c184370db75f6e22ee08b458d458f86b"
SIGNER = "b9f51ed5a76cd186c95108f21991b7d53a58fda98312a9e353e21a59b24203b6"
PACKAGE = "com.t3tools.t3code"
WEB_ID = "EXPO_PUBLIC_CLERK_GOOGLE_WEB_CLIENT_ID"
ANDROID_ID = "EXPO_PUBLIC_CLERK_GOOGLE_ANDROID_CLIENT_ID"
FIELDS = (
    "google_app_id",
    "google_api_key",
    "gcm_defaultSenderId",
    "project_id",
    "google_storage_bucket",
    "default_web_client_id",
)


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def output(*args):
    return subprocess.check_output(args, text=True, encoding="utf-8")


def reference(tools, cache, work, version):
    require(
        version == VERSION, "Update the Production APK pin for this T3 Code version."
    )
    cache.mkdir(parents=True, exist_ok=True)
    apk = cache / (DIGEST + ".apk")
    candidate = apk if apk.exists() else work / "reference.apk"
    if candidate != apk:
        url = (
            f"https://github.com/pingdotgg/t3code/releases/download/v{VERSION}/{ASSET}"
        )
        subprocess.run(
            [
                "curl",
                "-q",
                "--fail",
                "--location",
                "--silent",
                "--show-error",
                "--proto",
                "=https",
                "--max-time",
                "300",
                "--output",
                candidate,
                url,
            ],
            check=True,
        )
    with candidate.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    require(digest == DIGEST, f"Unexpected upstream APK checksum. Check {candidate}.")
    certs = output(tools / "apksigner", "verify", "--print-certs", candidate)
    signers = re.findall(
        r"^V[\d.]+ Signer: certificate SHA-256 digest: ([\da-f]+)$", certs, re.MULTILINE
    )
    require(signers == [SIGNER], "Unexpected upstream APK signing certificate.")
    badging = output(tools / "aapt2", "dump", "badging", candidate)
    require(
        f"package: name='{PACKAGE}' versionCode='845' versionName='2.4.1'" in badging,
        "Unexpected upstream Android application or version.",
    )
    if candidate != apk:
        candidate.replace(apk)
    return apk


def resources(tools, apk):
    # Accept one unqualified string per field. Never log the resource dump.
    dump = output(tools / "aapt2", "dump", "resources", apk)
    values = {}
    for block in re.split(r"(?m)^ +resource 0x[\da-f]+ ", dump):
        name, _, body = block.partition("\n")
        key = name.removeprefix("string/")
        if key not in FIELDS:
            continue
        match = re.fullmatch(r'\(\) "([A-Za-z0-9._:-]+)"', body.strip())
        require(key not in values and match, f"Ambiguous or invalid resource: {key}")
        values[key] = match[1]
    require(set(values) == set(FIELDS), "Missing Firebase or Google client resources.")
    sender = values["gcm_defaultSenderId"]
    require(
        sender.isdigit() and values["google_app_id"].startswith(f"1:{sender}:android:"),
        "Inconsistent Android Firebase app and sender IDs.",
    )
    return values


def settings(apk):
    with zipfile.ZipFile(apk) as archive:
        config = json.loads(archive.read("assets/app.config"))
    extra = config["extra"]
    require(
        config["android"]["package"] == PACKAGE
        and extra["appVariant"] == "production"
        and config["scheme"] == "t3code",
        "Unexpected Production Expo settings.",
    )
    return {key: extra[key] for key in ("clerk", "relay", WEB_ID, ANDROID_ID)}


def prepare(work, values, extra):
    web = values["default_web_client_id"]
    require(web == extra[WEB_ID], "Google Web client does not match Clerk.")
    client = {
        "client_info": {
            "mobilesdk_app_id": values["google_app_id"],
            "android_client_info": {"package_name": PACKAGE},
        },
        "api_key": [{"current_key": values["google_api_key"]}],
        "oauth_client": [{"client_type": 3, "client_id": web}],
    }
    project = {
        "project_number": values["gcm_defaultSenderId"],
        "project_id": values["project_id"],
        "storage_bucket": values["google_storage_bucket"],
    }
    payload = {
        "project_info": project,
        "client": [client],
        "configuration_version": "1",
    }
    (work / "google-services.json").write_text(json.dumps(payload), encoding="utf-8")
    # Clerk reads these public OAuth client IDs separately at prebuild time.
    with (work / "source/.env").open("a", encoding="utf-8") as env:
        for key in (WEB_ID, ANDROID_ID):
            require(
                re.fullmatch(r"[\w-]+\.apps\.googleusercontent\.com", extra[key]),
                "Invalid Google OAuth client ID.",
            )
            env.write(f"\n{key}={extra[key]}\n")


def verify(tools, apk, values, extra):
    require(
        resources(tools, apk) == values,
        "Rebuilt Google client resources differ from upstream.",
    )
    require(
        settings(apk) == extra,
        "Rebuilt Clerk or Relay configuration differs from upstream.",
    )
    manifest = output(
        tools / "aapt2", "dump", "xmltree", apk, "--file", "AndroidManifest.xml"
    )
    for value in (
        PACKAGE + ".callback",
        PACKAGE + ".hosted-callback",
        "t3code",
        "android.permission.POST_NOTIFICATIONS",
        "com.google.firebase.MESSAGING_EVENT",
        "expo.modules.t3agentnotifications.AgentMessagingService",
    ):
        require(f'"{value}"' in manifest, f"Missing Android manifest entry: {value}")
    with zipfile.ZipFile(apk) as archive:
        config = json.loads(archive.read("assets/app.config"))
        updates = config["updates"]
        in_app = config["android"]["versionCode"] >= 5
        require(
            ("android.permission.REQUEST_INSTALL_PACKAGES" in manifest) == in_app,
            "Unexpected installer permissions.",
        )
        require(
            updates["enabled"] is True
            and updates["url"] == "https://nas.home.xikai.site:9443/manifest"
            and updates["requestHeaders"] == {"expo-channel-name": "production"}
            and updates["checkAutomatically"] == ("NEVER" if in_app else "ON_LOAD")
            and updates["fallbackToCacheTimeout"] == 0
            and config["runtimeVersion"] == {"policy": "fingerprint"}
            and "expo.modules.updates.CODE_SIGNING_CERTIFICATE" in manifest
            and "expo.modules.updates.CODE_SIGNING_METADATA" in manifest
            and "u.expo.dev" not in manifest,
            "Unexpected Production update configuration.",
        )
        fingerprint = archive.read("assets/fingerprint").decode()
        require(
            fingerprint
            == json.loads((apk.parent / "runtime.json").read_bytes())["runtimeVersion"],
            "Embedded runtime does not match Expo fingerprint.",
        )
        bundle = archive.read("assets/index.android.bundle")
        require(
            all(
                marker in bundle
                for marker in (
                    b"Pi queue",
                    b"Queue a follow-up",
                    b"Auto-compact",
                    b"turn-failures:",
                    b"activity-branch:",
                    b"Show failed calls only",
                    b"Expand tool branch",
                )
            ),
            "Missing envY enhancements in the application bundle.",
        )
    print(
        "Verified Production Firebase, Clerk, Relay, notifications, OTA and envY bundle."
    )
    return fingerprint


if __name__ == "__main__":
    tools, cache, work = map(Path, sys.argv[1:4])
    baseline = cache / (DIGEST + ".json")
    if sys.argv[1] == "export":
        require(
            sys.argv[4] == VERSION and baseline.is_file(),
            "Build the Production APK on this machine before publishing.",
        )
        config = json.loads(baseline.read_bytes())
        prepare(work, config["values"], config["extra"])
        (work / "fingerprint").write_text(config["runtime"])
        sys.exit(0)
    ref = reference(tools, cache, work, sys.argv[4])
    if len(sys.argv) == 5:
        prepare(work, resources(tools, ref), settings(ref))
        print(
            "Generated temporary Production client settings from verified upstream APK."
        )
    else:
        values, extra = resources(tools, ref), settings(ref)
        runtime = verify(tools, Path(sys.argv[5]), values, extra)
        # Save only public client settings and the verified native runtime for SDK-free exports.
        tmp = work / "baseline.json"
        tmp.write_text(
            json.dumps({"runtime": runtime, "values": values, "extra": extra})
        )
        tmp.replace(baseline)
