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
            (path / "manifest.json").write_text(json.dumps({"session_id": sid}), encoding="utf-8")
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

    def test_missing_member_manifest_is_not_importable(self):
        (self.src / "two/manifest.json").unlink()
        with self.assertRaisesRegex(jb.BundleError, "成员清单"):
            self.load()
        self.assertFalse(self.dest.exists())

    def test_hash_mismatch_and_legacy_package(self):
        from io import BytesIO
        from zipfile import ZipFile
        data = jb.build_bundle(self.src, self.detail)
        with ZipFile(BytesIO(data)) as bundle:
            entries = {name: bundle.read(name) for name in bundle.namelist()}

        def repack():
            result = BytesIO()
            with ZipFile(result, "w") as out:
                for name, content in entries.items():
                    out.writestr(name, content)
            return result.getvalue()

        entries["sessions/two/raw.bin"] = b"changed"
        with self.assertRaisesRegex(jb.BundleError, "哈希"):
            jb.import_bundle(repack(), self.dest)
        self.assertFalse(self.dest.exists())
        entries["sessions/two/raw.bin"] = b"two"
        manifest = json.loads(entries[jb.MANIFEST_NAME])
        del manifest["sha256"]
        entries[jb.MANIFEST_NAME] = json.dumps(manifest)
        self.assertTrue(jb.import_bundle(repack(), self.dest)["imported"])
        record = json.loads((self.dest / "two/import.json").read_text(encoding="utf-8"))
        self.assertFalse(record["verified"])

    def test_origin_and_joint_start(self):
        self.load()
        self.assertEqual(js.read_joints(self.dest)[0]["opened_utc"], self.detail["opened_utc"])
        record = json.loads((self.dest / "one/import.json").read_text(encoding="utf-8"))
        self.assertTrue(record["verified"])
        self.assertTrue(record["bundle_sha256"])


class RunTests(unittest.TestCase):
    def test_single_run_across_firmwares(self):
        from concurrent.futures import ThreadPoolExecutor
        from threading import Event
        from unittest.mock import Mock
        from webconsole.runner_registry import Runner, RunnerRegistry, RequestError
        entered, release, attempted = Event(), Event(), Event()
        bus = object()

        def make_runner(name):
            runner = Mock(event_bus=bus)
            runner.store.runs_dir = Path("runs")
            runner.active_run_port.return_value = None

            def start():
                if name == "a":
                    entered.set()
                    release.wait(2)
                runner.active_run_port.return_value = {"run_id": name}
                return {"run_id": name}
            runner.start.side_effect = start
            return Runner(name, runner)

        registry = RunnerRegistry([make_runner("a"), make_runner("b")], primary="a")

        def second():
            attempted.set()
            return registry.start("b")

        with ThreadPoolExecutor(2) as pool:
            first = pool.submit(registry.start, "a")
            self.assertTrue(entered.wait(1))
            other = pool.submit(second)
            self.assertTrue(attempted.wait(1))
            try:
                with self.assertRaises(TimeoutError):
                    other.result(timeout=0.1)
                self.assertFalse(registry.require("b").start.called)
            finally:
                release.set()
            self.assertEqual(first.result()["run_id"], "a")
            with self.assertRaises(RequestError):
                other.result()

    def test_invalid_options(self):
        from webconsole import server
        with self.assertRaisesRegex(server.RequestError, "reset.*project_options"):
            server._run_options({"reset": "false", "project_options": []}, False)
        self.assertEqual(server._run_options({}, True), (True, {}))
        self.assertEqual(server._run_options({"reset": False}, True), (False, {}))

    def test_refused_begin_never_sends_a_chunk(self):
        from unittest.mock import Mock, call
        from webconsole.host_scenario_runner import execute_image_roundtrip, TestRunError
        protocol, transport, store = Mock(), Mock(), Mock()
        store.read_json.return_value = None
        for x in ("list", "begin", "chunk", "cancel"):
            getattr(protocol, x + "_command").return_value = x
        protocol.validate_listing.return_value = []
        protocol.parse_line.side_effect = lambda line: line
        transport.read_line.side_effect = [
            dict(event="LIST", complete=True),
            dict(run_id="r", case_id="x", version=1, event="ERROR", reason="begin refused"),
        ]
        with self.assertRaisesRegex(TestRunError, "begin refused"):
            execute_image_roundtrip(
                protocol=protocol, transport=transport, store=store, run_id="r",
                prepared={"case": dict(id="x", version=1, timeout_s=2),
                          "safety": {"limits": dict(input_bytes=16, total_bytes=16, chunk_bytes=8)}},
                input_bytes=b"abc",
            )
        self.assertEqual(transport.write_line.call_args_list, [call("list"), call("begin"), call("cancel")])


class StageTests(unittest.TestCase):
    def run_stage(self, chunks, markers):
        from unittest.mock import Mock
        from threading import Event
        import time
        from webconsole import pipeline, device_dialogue as dialogue, step_lifecycle
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        raw = Path(temp.name) / "raw.bin"
        port = Mock(in_waiting=1)
        queue = iter(chunks)

        def read(n):
            data = next(queue, b"")
            if not data:
                time.sleep(0.045)
            return data

        port.read.side_effect = read
        runner = object.__new__(pipeline.Pipeline)
        runner._run = dict(run_id="fake", observe_seconds=0, port="fake", target="fake", reset_pulse=False)
        runner._cancel = Event()
        runner._evidence_cursor = step_lifecycle.EvidenceCursor()
        runner._target_supports = lambda x: False
        runner._open_transport = lambda x: port
        runner._verify_identity_after_flash = lambda *args: ""
        runner.store = Mock()
        runner.store.open_raw_sink.side_effect = lambda x: raw.open("wb")
        runner.store.read_json.return_value = {}
        runner.devices = Mock()
        exchanges = tuple(dialogue.DeviceExchange(
            purpose="reply", send="read", stage_id="check" + str(i),
            wait_for=marker, wait_seconds=0.2, miss_notice="miss",
        ) for i, marker in enumerate(markers))
        runner._dialogue = lambda: dialogue.DeviceDialogue(source="test", exchanges=exchanges)
        results = []
        shown = []

        def emit(kind, **fields):
            if kind == step_lifecycle.TEST_STEP_KIND and fields.get("status") in ("PASS", "FAIL"):
                results.append(fields)
            if kind == "raw":
                shown.append((fields["line"], raw.read_bytes()))

        runner._emit = emit
        runner._step_observe()
        return raw.read_bytes(), results, shown

    def test_pause_only_changes_preview(self):
        for chunks in ([b"init\nREADY\nend\n"], [b"init\nREA", b"", b"DY\nend\n"]):
            raw, results, shown = self.run_stage(chunks, ["READY"])
            self.assertEqual(raw, b"init\nREADY\nend\n")
            self.assertEqual(results[0]["status"], "PASS")
            self.assertEqual(results[0]["evidence_refs"][0]["anchor_line"], 2)
            for text, saved in shown:
                self.assertIn(text.encode(), saved)

    def test_previous_stage_cannot_answer_next_command(self):
        _, results, _ = self.run_stage([b"READY\nACK\n"], ["ACK", "READY"])
        self.assertEqual([row["status"] for row in results], ["PASS", "FAIL"])

    def test_partial_from_previous_stage_is_not_a_new_reply(self):
        _, results, _ = self.run_stage([b"ACK\nREA", b"DY\n"], ["ACK", "READY"])
        self.assertEqual([row["status"] for row in results], ["PASS", "FAIL"])

    def test_incomplete_marker_is_only_preview(self):
        raw, results, shown = self.run_stage([b"init\nREADY", b""], ["READY"])
        self.assertEqual(raw, b"init\nREADY")
        self.assertIn(("READY", raw), shown)
        self.assertEqual(results[0]["status"], "FAIL")


class BoundaryTests(unittest.TestCase):
    def test_orchestrators_reject_target_knowledge(self):
        from unittest.mock import patch
        from webconsole import platform_boundary as b
        self.assertEqual(b.module_layer("pipeline"), b.LAYER_CORE)
        self.assertFalse(b.orchestration_problems())
        with tempfile.TemporaryDirectory() as folder:
            for module in ("pipeline", "hwops_runner"):
                files = b.module_files()
                path = Path(folder) / (module + ".py")
                original = files[module].read_text(encoding="utf-8")
                files[module] = path
                with patch.object(b, "module_files", return_value=files):
                    for injection in ("from targets import telink_target",
                                      "import targets.stm32_target",
                                      "if platform == 'TL721X': pass",
                                      "if tool == 'platformio': pass",
                                      "if broken"):
                        with self.subTest(module=module, injection=injection):
                            path.write_text(original + "\n" + injection + "\n", encoding="utf-8")
                            self.assertTrue(b.orchestration_problems())

    def test_orchestrators_cannot_opt_out(self):
        from unittest.mock import patch
        from webconsole import platform_boundary as b
        with patch.dict(b.MODULE_LAYERS, {"pipeline": b.LAYER_TARGET_ESP32}):
            self.assertTrue(b.orchestration_problems())
        with patch.object(b, "COMPOSITION_MODULES", (*b.COMPOSITION_MODULES, "hwops_runner")):
            self.assertTrue(b.orchestration_problems())

    def test_missing_declaration_or_file(self):
        from webconsole import platform_boundary as b
        files = b.module_files()
        self.assertIn("telink_target", files)
        files.pop("pipeline")
        files["unregistered"] = Path("unregistered.py")
        problems = " ".join(b.module_layer_problems(files))
        self.assertIn("pipeline", problems)
        self.assertIn("unregistered", problems)


if __name__ == "__main__":
    unittest.main()
