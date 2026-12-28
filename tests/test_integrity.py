"""平台证据与资源回归。只用临时目录和模拟设备。"""
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
from webconsole import joint_bundle as jb, joint_session as js


class BundleTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.src = Path(temp.name) / "source"
        self.dest = Path(temp.name) / "imports"
        self.detail = dict(joint_id="joint-1", opened_utc="2026-01-01T01:00:00Z", members=[])
        for sid in ("one", "two"):
            path = self.src / sid
            path.mkdir(parents=True)
            (path / "raw.bin").write_bytes(sid.encode())
            self.detail["members"].append(dict(session_id=sid, instance_id=sid,
                                                opened_utc="2026-01-01T00:00:00Z"))

    def load(self):
        return jb.import_bundle(jb.build_bundle(self.src, self.detail), self.dest)

    def test_collision_does_not_publish_other_members(self):
        (self.dest / "two").mkdir(parents=True)
        raw = self.dest / "two/raw.bin"
        raw.write_bytes(b"local")
        with self.assertRaises(jb.BundleError):
            self.load()
        self.assertEqual(raw.read_bytes(), b"local")
        self.assertFalse((self.dest / "one").exists())
        self.assertFalse(js.read_joints(self.dest))

    def test_duplicate_is_read_only(self):
        self.load()
        self.assertFalse(self.load()["imported"])
        (self.src / "one/decoded.log").write_bytes(b"other")
        with self.assertRaises(jb.BundleError):
            self.load()
        self.assertFalse((self.dest / "one/decoded.log").exists())

    def test_local_collision_and_rollback(self):
        from unittest.mock import patch
        data = jb.build_bundle(self.src, self.detail)
        with self.assertRaises(jb.BundleError):
            jb.import_bundle(data, self.dest, local_dir=self.src)
        with patch.object(Path, "replace", side_effect=OSError("no space")):
            with self.assertRaises(jb.BundleError):
                jb.import_bundle(data, self.dest)
        self.assertFalse(list(self.dest.iterdir()))

    def test_origin_and_joint_start(self):
        self.load()
        self.assertEqual(js.read_joints(self.dest)[0]["opened_utc"], self.detail["opened_utc"])
        record = json.loads((self.dest / "one/import.json").read_text(encoding="utf-8"))
        self.assertTrue(record["verified"])
        self.assertTrue(record["bundle_sha256"])


if __name__ == "__main__":
    unittest.main()
