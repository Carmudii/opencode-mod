import contextlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from harness2.core import tree
from harness2.demo import BASE_SCRIPT, DemoProposer
from harness2.substrate.opencode import OPENCODE_SURFACE
from opencode_harness2.cli import _locked_output, _version, main
from test_executor import _cleanup_process_fixture, _running


class CliTests(unittest.TestCase):
    def test_native_model_selection_is_used_by_all_default_roles(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "source"
            source.mkdir()
            config = root / "config.json"
            config.write_text(json.dumps({"model": {"providerID": "local", "model": "family/model", "variant": "high"}, "providers": {"local": {"models": {"family/model": {}}}}}))
            output = root / "result"
            args = ["--runtime", "v2", "--config", str(config), "--opencode", sys.executable, "run", "--project", str(source), "--output", str(output), "--dry-run", "Describe input"]
            for overrides, expected in (([], "local/family/model#high"), (["--solver", "local/override"], "local/override")):
                capture, errors = io.StringIO(), io.StringIO()
                with self.subTest(overrides=overrides), contextlib.redirect_stdout(capture), contextlib.redirect_stderr(errors), patch("opencode_harness2.cli.OpenCodeExecutor.run", side_effect=AssertionError("unexpected inference")):
                    self.assertEqual(main(args + overrides), 0, errors.getvalue())
                    self.assertEqual(json.loads(capture.getvalue())["models"], {role: expected for role in ("solver", "improver", "selector")})
                    self.assertFalse(output.exists())

    def test_version_check_cleans_owned_children_on_success_and_failure(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            unrelated = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"], start_new_session=True)
            try:
                for exit_code in (0, 9):
                    with self.subTest(exit_code=exit_code):
                        record_path = root / f"processes-{exit_code}.json"
                        code = f'''import json,os,pathlib,subprocess,sys
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
pathlib.Path({str(record_path)!r}).write_text(json.dumps({{"child": child.pid, "group": os.getpgrp(), "root": os.environ["OPENCODE_TEST_HOME"]}}))
print("2.0.25", flush=True)
sys.exit({exit_code})
'''
                        try:
                            if exit_code:
                                with self.assertRaisesRegex(RuntimeError, "supported OpenCode version"):
                                    _version((sys.executable, "-c", code), "v2")
                            else:
                                self.assertEqual(_version((sys.executable, "-c", code), "v2"), "2.0.25")
                            record = json.loads(record_path.read_text())
                            deadline = time.monotonic() + 3
                            while _running(record["child"]) and time.monotonic() < deadline:
                                time.sleep(0.02)
                            self.assertFalse(_running(record["child"]), "Version check left an owned child alive")
                            self.assertIsNone(unrelated.poll())
                            self.assertFalse(Path(record["root"]).exists())
                        finally:
                            if record_path.exists():
                                _cleanup_process_fixture(json.loads(record_path.read_text()))
            finally:
                unrelated.kill()
                unrelated.wait(timeout=3)

    def test_runtime_resume_ignores_caller_files_but_fences_runtime_changes(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            source = root / "source"
            source.mkdir()
            (source / "input.txt").write_text("input")
            runtime = root / "runtime"
            (runtime / "src").mkdir(parents=True)
            entry = runtime / "src/index.ts"
            entry.write_text("original runtime")
            caller = root / "caller"
            (caller / "src").mkdir(parents=True)
            (caller / "src/index.ts").write_text("unrelated project entrypoint")
            (caller / "run").write_text("unrelated file named after a Bun argument")
            config = root / "config.json"
            config.write_text(json.dumps({"model": "local/model", "provider": {"local": {}}}))
            settings = root / "settings.json"
            settings.write_text(json.dumps({"config": str(config), "command": [sys.executable, "run", "--cwd", str(runtime), "--conditions=browser", "src/index.ts"]}))
            args = ["--settings", str(settings), "run", "--project", str(source), "--output", str(root / "result"), "Describe input"]
            with patch("opencode_harness2.cli._version", return_value="fixture"), patch("opencode_harness2.cli.schedule.run_sweep", return_value={"domains": []}) as sweep, contextlib.redirect_stdout(io.StringIO()):
                with contextlib.chdir(root):
                    self.assertEqual(main(args), 0)
                errors = io.StringIO()
                with contextlib.chdir(caller), contextlib.redirect_stderr(errors):
                    self.assertEqual(main(args), 0, errors.getvalue())
                entry.write_text("changed runtime")
                with contextlib.chdir(root), contextlib.redirect_stderr(errors):
                    self.assertEqual(main(args), 1)
                self.assertIn("Experiment inputs changed", errors.getvalue())
                self.assertEqual(sweep.call_count, 2)

    def test_resume_rejects_changed_environment_and_file_references(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "source"
            source.mkdir()
            (source / "input.txt").write_text("input")
            key = root / "key.txt"
            key.write_text("fixture-one")
            config = root / "config.json"
            config.write_text(json.dumps({"model": "local/model", "provider": {"local": {"env": ["HARNESS2_TEST_AUTH"], "options": {"baseURL": "{env:HARNESS2_TEST_URL}", "apiKey": "{file:key.txt}"}}}}))
            args = ["--runtime", "v2", "--config", str(config), "--opencode", sys.executable, "run", "--project", str(source), "--output", str(root / "result"), "Describe input"]
            with patch.dict(os.environ, {"HARNESS2_TEST_URL": "http://fixture-one.invalid", "HARNESS2_TEST_AUTH": "auth-fixture-one"}), patch("opencode_harness2.cli._version", return_value="fixture"), patch("opencode_harness2.cli.schedule.run_sweep", return_value={"domains": []}) as sweep, contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(main(args), 0)
                for kind in ("environment", "declared_env", "file"):
                    os.environ["HARNESS2_TEST_URL"] = "http://fixture-two.invalid" if kind == "environment" else "http://fixture-one.invalid"
                    os.environ["HARNESS2_TEST_AUTH"] = "auth-fixture-two" if kind == "declared_env" else "auth-fixture-one"
                    if kind == "file":
                        key.write_text("fixture-two")
                    with self.subTest(kind=kind), contextlib.redirect_stderr(io.StringIO()):
                        self.assertEqual(main(args), 1)
                self.assertEqual(sweep.call_count, 1)

    def test_complete_cli_resume_and_model_source_config_fences(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "source"
            source.mkdir()
            (source / "ledger.csv").write_text("amount\n100\n-20\n")
            tasks = root / "tasks.json"
            tasks.write_text(json.dumps({"tasks": [{"id": "ledger", "domain": "accounting", "prompt": "Sum signed ledger.csv amounts.", "source_dir": "source", "deliverables": ["output/answer.md"]}]}))
            base = tree.write_tree(OPENCODE_SURFACE, {"systemprompt.md": "Sum using scripts/summarize.py", "scripts/summarize.py": BASE_SCRIPT}, root / "base")
            config = root / "config.json"
            initial = json.dumps({"model": "local/model", "provider": {"local": {"options": {"apiKey": "fixture-only"}}}})
            config.write_text(initial)
            args = ["--runtime", "v2", "--config", str(config), "--opencode", sys.executable, "run", "--tasks", str(tasks), "--harness", str(base), "--output", str(root / "result"), "--mode", "sequential", "--k", "1"]
            calls = []

            def execute(workspace, prompt, model, **options):
                calls.append(model)
                out = workspace / "output"
                out.mkdir(exist_ok=True)
                completed = subprocess.run([sys.executable, str(options["harness_dir"] / "scripts/summarize.py"), str(workspace / "ledger.csv")], capture_output=True, text=True, timeout=30)
                (out / "answer.md").write_text(completed.stdout)
                return subprocess.CompletedProcess([], 0, json.dumps({"type": "text", "part": {"text": completed.stdout}}), "")

            def proposer(spec, **_options):
                return DemoProposer(spec)

            with patch("opencode_harness2.cli._version", return_value="fixture"), patch("opencode_harness2.cli.OpenCodeProposer", side_effect=proposer), patch("opencode_harness2.cli.OpenCodeExecutor.run", side_effect=execute), contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(main(args), 0)
                count = len(calls)
                self.assertGreater(count, 0)
                self.assertEqual(main(args), 0)
                self.assertEqual(len(calls), count)
                report = json.loads((root / "result/report.json").read_text())
                self.assertEqual(report["domains"][0]["failed"], 0)
                for change in ("model", "source", "config"):
                    modified = args + ["--solver", "local/other"] if change == "model" else args
                    if change == "source":
                        (source / "ledger.csv").write_text("amount\n200\n")
                    if change == "config":
                        (source / "ledger.csv").write_text("amount\n100\n-20\n")
                        config.write_text(initial.replace("fixture-only", "different-fixture"))
                    errors = io.StringIO()
                    with contextlib.redirect_stderr(errors):
                        self.assertEqual(main(modified), 1)
                    self.assertIn("Experiment inputs changed", errors.getvalue())
                    self.assertEqual(len(calls), count)
                self.assertEqual((source / "ledger.csv").read_text(), "amount\n100\n-20\n")
                self.assertFalse((source / "output").exists())

    def test_same_experiment_cannot_run_concurrently(self):
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / "experiment"
            with _locked_output(output):
                with self.assertRaisesRegex(RuntimeError, "already running"):
                    with _locked_output(output):
                        self.fail("second owner acquired an active experiment")


if __name__ == "__main__":
    unittest.main()
