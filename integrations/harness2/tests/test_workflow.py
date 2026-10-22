import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from harness2.core import schedule, tree
from harness2.core.spec import BenchPrompts, BenchSpec, ChannelSpec
from harness2.demo import BASE_SCRIPT, DemoAdapter, DemoProposer
from harness2.substrate.opencode import OPENCODE_SURFACE
from opencode_harness2.cli import main
from opencode_harness2.local import LocalTask, LocalTaskAdapter


class WorkflowTests(unittest.TestCase):
    def test_real_upstream_recursion_selection_library_and_resume(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            original = DemoAdapter(root / "original")
            reference_prop = DemoProposer(original.spec.channels["proposer"])
            reference = schedule.run_domain(
                "accounting", original.tasks(), 2, adapter=original, prop=reference_prop,
                runs_root=original.spec.runs_root, library_root=root / "original/library",
                modes=("agg", "seq"),
            )
            self.assertEqual(reference["failed"], 0)
            base = root / "base"
            tree.write_tree(OPENCODE_SURFACE, {"systemprompt.md": "Sum using scripts/summarize.py.\n", "scripts/summarize.py": BASE_SCRIPT}, base)
            channel = ChannelSpec("opencode", "local/deterministic", timeout=30)
            spec = BenchSpec("local", root / "local/rollouts", "workspace_config", BenchPrompts(work="reconcile signed amounts in a transaction ledger"), {"proposer": channel, "selector": channel})
            tasks = [LocalTask(task, "accounting", original.task_prompt(task), original.task_files(task), ("output/answer.md",)) for task in original.tasks()]
            executions = []

            def runner(*, workspace, prompt, harness_dir, timeout):
                executions.append(workspace)
                result = subprocess.run([sys.executable, str(harness_dir / "scripts/summarize.py"), str(workspace / "ledger.csv")], capture_output=True, text=True, timeout=timeout)
                (workspace / "output").mkdir(exist_ok=True)
                (workspace / "output/answer.md").write_text(result.stdout)
                return subprocess.CompletedProcess(result.args, result.returncode, json.dumps({"type": "text", "part": {"text": result.stdout}}), result.stderr)

            adapter = LocalTaskAdapter(tasks, spec=spec, base_harness=base, runner=runner)
            prop = DemoProposer(channel)
            kwargs = dict(adapter=adapter, prop=prop, selector_prop=prop, runs_root=root / "local/runs", library_root=root / "local/library", modes=("agg", "seq"))
            actual = schedule.run_domain("accounting", adapter.tasks(), 2, **kwargs)
            self.assertEqual(actual["failed"], 0)
            self.assertEqual(actual["done"], reference["done"])
            self.assertEqual(len(executions), original.execution_count)
            # Independent proposals run concurrently; completion order is intentionally unspecified.
            self.assertCountEqual([call.label for call in prop._calls], [call.label for call in reference_prop._calls])
            self.assertTrue(list((root / "local/library").rglob("EXPERIENCE.md")))
            count, calls = len(executions), len(prop._calls)
            resumed = schedule.run_domain("accounting", adapter.tasks(), 2, **kwargs)
            self.assertEqual(resumed["failed"], 0)
            self.assertEqual(len(executions), count)
            self.assertEqual(len(prop._calls), calls)
            self.assertIn("if amount > 0", (base / "scripts/summarize.py").read_text())
            self.assertFalse(any((task.source_dir / "output").exists() for task in tasks))

    def test_cli_dry_run_never_dispatches_and_writes_nothing(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            project = root / "project"
            project.mkdir()
            (project / "source.txt").write_text("original")
            config = root / "config.json"
            config.write_text(json.dumps({"model": "local/model", "provider": {"local": {}}}))
            output = root / "experiment"
            with patch("opencode_harness2.cli.OpenCodeExecutor.run", side_effect=AssertionError("unexpected model call")):
                result = main(["--runtime", "v2", "--config", str(config), "--opencode", sys.executable, "run", "--project", str(project), "--output", str(output), "--dry-run", "Check source"])
            self.assertEqual(result, 0)
            self.assertFalse(output.exists())
            self.assertEqual((project / "source.txt").read_text(), "original")


if __name__ == "__main__":
    unittest.main()
