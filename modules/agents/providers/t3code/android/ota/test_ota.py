"""Offline tests for the standalone Android OTA tools."""

import base64
import hashlib
import subprocess
import tempfile
import unittest
from pathlib import Path
from uuid import uuid4

from client import rollback
from server.releases import URL, activate, encode, history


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
