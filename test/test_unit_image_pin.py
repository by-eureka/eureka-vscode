import hashlib
import io
import json
from pathlib import Path
import runpy
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import URLError


SCRIPT = Path(__file__).resolve().parents[1] / "scripts/release/pin-core.py"
REVISION = "a" * 40
REGISTRY = "https://ghcr.io/v2/by-eureka/eureka-vscode-runtime/manifests/"


def digest(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


class ImagePinTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.lock = self.root / "runtime-lock.json"
        self.original = b'{"dockerImages":{"core":"previous"},"keep":"existing"}\n'
        self.lock.write_bytes(self.original)
        self.descriptors = []
        self.blobs = {}
        for arch in ("amd64", "arm64"):
            raw = json.dumps({"schemaVersion": 2, "config": {"digest": digest(arch.encode())}}).encode()
            ref = digest(raw)
            self.blobs[ref] = raw
            self.descriptors.append({"digest": ref, "platform": {"os": "linux", "architecture": arch}})
        self.seen = []
        self.bad_header = None

    def registry(self, request, timeout):
        self.assertEqual(timeout, 30)
        if isinstance(request, str):
            self.assertEqual(request, "https://ghcr.io/token?service=ghcr.io&scope=repository:by-eureka/eureka-vscode-runtime:pull")
            return io.BytesIO(b'{"token":"fixture"}')
        self.assertEqual(request.get_header("Authorization"), "Bearer fixture")
        self.assertIn("application/vnd.oci.image.index.v1+json", request.get_header("Accept"))
        ref = request.full_url.removeprefix(REGISTRY)
        self.seen.append(ref)
        if ref == REVISION + "-core":
            raw = json.dumps({"schemaVersion": 2, "manifests": self.descriptors}).encode()
        elif ref in self.blobs:
            raw = self.blobs[ref]
        else:
            raise URLError("missing registry manifest")
        response = io.BytesIO(raw)
        response.headers = {"Docker-Content-Digest": digest(raw) if ref != self.bad_header else digest(b"other")}
        return response

    def pin(self, revision=REVISION):
        namespace = runpy.run_path(str(SCRIPT))
        main = namespace["main"]
        with patch.dict(main.__globals__, {"__file__": str(self.root / "scripts/release/pin-core.py"), "urlopen": self.registry}), \
             patch.object(sys, "argv", ["pin-core.py", revision]):
            main()

    def test_pin_requires_both_child_manifests_before_updating_lock(self):
        self.descriptors.append({"digest": "unused", "platform": {"os": "unknown", "architecture": "unknown"}})
        self.pin()
        raw = json.dumps({"schemaVersion": 2, "manifests": self.descriptors}).encode()
        self.assertEqual(json.loads(self.lock.read_bytes()), {
            "dockerImages": {"core": "ghcr.io/by-eureka/eureka-vscode-runtime@" + digest(raw)},
            "dockerSourceCommit": REVISION, "keep": "existing",
        })
        self.assertEqual(self.seen, [REVISION + "-core", *self.blobs])

    def test_invalid_revision_never_contacts_registry(self):
        with self.assertRaises(SystemExit), patch("urllib.request.urlopen") as request:
            with patch.object(sys, "argv", ["pin-core.py", "dev"]):
                runpy.run_path(str(SCRIPT), run_name="__main__")
        request.assert_not_called()
        self.assertEqual(self.lock.read_bytes(), self.original)

    def test_missing_platform_or_child_preserves_lock(self):
        removed = self.descriptors.pop()
        with self.assertRaisesRegex(ValueError, "platform"):
            self.pin()
        self.descriptors.append(removed)
        del self.blobs[removed["digest"]]
        with self.assertRaises(URLError):
            self.pin()
        self.assertEqual(self.lock.read_bytes(), self.original)

    def test_duplicate_architecture_and_mutable_child_ref_preserve_lock(self):
        self.descriptors.append(dict(self.descriptors[0]))
        with self.assertRaisesRegex(ValueError, "platform"):
            self.pin()
        self.assertEqual(self.lock.read_bytes(), self.original)
        self.descriptors.pop()
        self.blobs["latest"] = self.blobs[self.descriptors[0]["digest"]]
        self.descriptors[0]["digest"] = "latest"
        with self.assertRaisesRegex(ValueError, "digest"):
            self.pin()
        self.assertEqual(self.lock.read_bytes(), self.original)

    def test_digest_header_and_requested_child_must_match_body(self):
        self.bad_header = REVISION + "-core"
        with self.assertRaisesRegex(ValueError, "digest mismatch"):
            self.pin()
        self.assertEqual(self.lock.read_bytes(), self.original)
        self.bad_header = None
        self.blobs[self.descriptors[1]["digest"]] = b'{"changed":true}'
        with self.assertRaisesRegex(ValueError, "digest mismatch"):
            self.pin()
        self.assertEqual(self.lock.read_bytes(), self.original)
