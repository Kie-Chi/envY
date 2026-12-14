"""Offline tests for the standalone Android OTA tools."""

import base64
import hashlib
import json
import socket
import subprocess
import tempfile
import unittest
from pathlib import Path
from uuid import uuid4

from client import rollback
from server.releases import URL, activate, encode, history, latest_apk
from server.serve import Handler, IPv4Server, IPv6Server


class ListenerTests(unittest.TestCase):
    def test_ipv4_is_restricted_to_the_home_lan(self):
        with IPv4Server(("127.0.0.1", 0), Handler, bind_and_activate=False) as server:
            self.assertTrue(server.verify_request(None, ("192.168.255.42", 1234)))
            self.assertFalse(server.verify_request(None, ("192.168.254.42", 1234)))

    @unittest.skipUnless(socket.has_ipv6, "IPv6 unavailable")
    def test_ipv6_leaves_ipv4_on_its_own_listener(self):
        with IPv6Server(("::", 0), Handler, bind_and_activate=False) as ipv6:
            ipv6.server_bind()
            self.assertEqual(
                ipv6.socket.getsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY), 1
            )
            self.assertTrue(ipv6.verify_request(None, ("2001:db8::1", 1234, 0, 0)))
            port = ipv6.server_port
            with IPv4Server(("127.0.0.1", port), Handler) as ipv4:
                self.assertEqual(ipv4.server_port, port)


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.data = self.root / "data"
        (self.data / "assets").mkdir(parents=True)
        self.key = self.root / "test.key"
        subprocess.run(["openssl", "genrsa", "-out", self.key, "2048"], check=True)
        subprocess.run(
            [
                "openssl",
                "rsa",
                "-in",
                self.key,
                "-pubout",
                "-out",
                self.root / "signing.pub",
            ],
            check=True,
            stderr=subprocess.DEVNULL,
        )

    def stage(self, number, runtime="a"):
        folder = self.root / str(uuid4())
        (folder / "assets").mkdir(parents=True)
        payload = str(number).encode()
        digest = hashlib.sha256(payload).digest()
        name = digest.hex() + ".bundle"
        (folder / "assets" / name).write_bytes(payload)
        manifest = {
            "id": folder.name,
            "createdAt": f"2026-12-13T12:00:{number:02}.000Z",
            "runtimeVersion": runtime,
            "launchAsset": {
                "url": f"{URL}/assets/{name}",
                "hash": base64.urlsafe_b64encode(digest).decode().rstrip("="),
            },
            "assets": [],
        }
        return self.signed(folder, manifest)

    def apk(self, number, code=5):
        folder = self.root / str(uuid4())
        (folder / "apk").mkdir(parents=True)
        payload = b"android test"
        digest = hashlib.sha256(payload).hexdigest()
        (folder / "apk" / (digest + ".apk")).write_bytes(payload)
        return self.signed(
            folder,
            {
                "kind": "android-apk",
                "id": folder.name,
                "packageName": "com.t3tools.t3code",
                "versionCode": code,
                "versionName": "2.4.1",
                "notes": "Update <b>test</b>",
                "createdAt": f"2026-12-13T12:00:{number:02}.000Z",
                "sha256": digest,
                "size": len(payload),
            },
        )

    def signed(self, folder, manifest):
        signature = subprocess.check_output(
            ["openssl", "dgst", "-sha256", "-sign", self.key], input=encode(manifest)
        )
        (folder / "release.json").write_bytes(
            encode(
                {
                    "manifest": manifest,
                    "signature": base64.b64encode(signature).decode(),
                }
            )
        )
        return folder

    def test_activation_keeps_ten_and_reclaims_unused_assets(self):
        previous = "empty"
        for number in range(12):
            folder = self.stage(number)
            activate(self.root, folder, previous)
            previous = folder.name
        entries = history(self.data)
        self.assertEqual(len(entries), 10)
        self.assertEqual(entries[0]["manifest"]["id"], previous)
        self.assertEqual(
            {p.read_bytes() for p in (self.data / "assets").iterdir()},
            {str(n).encode() for n in range(2, 12)},
        )

    def test_rejects_stale_writer_bad_signature_and_bad_content_before_switch(self):
        current = self.stage(1)
        activate(self.root, current, "empty")
        before = (self.data / "history.json").read_bytes()
        with self.assertRaisesRegex(ValueError, "Another release"):
            activate(self.root, self.stage(2), "empty")
        tampered = self.stage(3)
        release = tampered / "release.json"
        release.write_bytes(
            release.read_bytes().replace(
                b'"runtimeVersion":"a"', b'"runtimeVersion":"b"'
            )
        )
        with self.assertRaises(subprocess.CalledProcessError):
            activate(self.root, tampered, current.name)
        corrupt = self.stage(4)
        next((corrupt / "assets").iterdir()).write_bytes(b"corrupted")
        with self.assertRaisesRegex(ValueError, "Corrupt asset"):
            activate(self.root, corrupt, current.name)
        self.assertEqual((self.data / "history.json").read_bytes(), before)

    def test_apk_is_independent_and_requires_a_new_verified_version(self):
        self.assertIsNone(latest_apk(self.data))
        ota = self.stage(1)
        activate(self.root, ota, "empty")
        first = self.apk(2)
        activate(self.root, first, "empty")
        initial = latest_apk(self.data)
        self.assertEqual(initial["manifest"]["id"], first.name)
        with self.assertRaisesRegex(ValueError, "non-increasing"):
            activate(self.root, self.apk(3), first.name)
        corrupt = self.apk(4, 6)
        next((corrupt / "apk").iterdir()).write_bytes(b"damaged test")
        with self.assertRaisesRegex(ValueError, "Corrupt APK"):
            activate(self.root, corrupt, first.name)
        tampered = self.apk(5, 6)
        path = tampered / "release.json"
        entry = json.loads(path.read_bytes())
        entry["manifest"]["versionCode"] = 9
        path.write_bytes(encode(entry))
        with self.assertRaises(subprocess.CalledProcessError):
            activate(self.root, tampered, first.name)
        self.assertEqual(latest_apk(self.data), initial)
        activate(self.root, self.apk(6, 6), first.name)
        self.assertEqual(latest_apk(self.data)["manifest"]["versionCode"], 6)
        self.assertEqual(history(self.data)[0]["manifest"]["id"], ota.name)

    def test_rollback_stays_on_the_current_runtime(self):
        first, other, last = self.stage(1), self.stage(2, "b"), self.stage(3)
        activate(self.root, first, "empty")
        activate(self.root, other, first.name)
        activate(self.root, last, other.name)
        entries = history(self.data)
        self.assertEqual(rollback(entries, None)["metadata"]["rollbackOf"], first.name)
        with self.assertRaises(SystemExit):
            rollback(entries, other.name)


if __name__ == "__main__":
    unittest.main()
