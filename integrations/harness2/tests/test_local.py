import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path

from harness2.core import schedule, tree
from harness2.core.spec import BenchPrompts, BenchSpec, ChannelSpec
from harness2.demo import BASE_SCRIPT, DemoProposer
from harness2.substrate.opencode import OpencodeSubstrate

from opencode_harness2.local import (
    LocalTask,
    LocalTaskAdapter,
    adapter_identity,
    load_tasks,
    source_fingerprint,
)


class LocalAdapterTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.source = self.root / "project"
        self.source.mkdir()
        (self.source / "input.txt").write_text("original\n")
        self.base = self.root / "base"
        self.surface = OpencodeSubstrate().surface()
        baseline = {name: "" for name in self.surface.always_on}
        baseline["systemprompt.md"] = "Do the requested project work.\n"
        tree.write_tree(self.surface, baseline, self.base)
        channel = ChannelSpec("opencode", "local/deterministic")
        self.spec = BenchSpec(
            name="local",
            runs_root=self.root / "runs",
            install_mode="workspace_config",
            prompts=BenchPrompts(work="produce the requested local project changes"),
            channels={"proposer": channel, "selector": channel},
            allow_subagents=True,
        )
        self.task = LocalTask(
            "task-1", "engineering", "Create the requested result.", self.source,
            ("output/result.txt",),
        )
        self.calls = []

    def runner(self, *, workspace, harness_dir, prompt, timeout):
        self.calls.append((workspace, harness_dir, prompt, timeout))
        (workspace / "input.txt").write_text("changed in the rollout\n")
        (workspace / "output").mkdir(exist_ok=True)
        (workspace / "output/result.txt").write_text("actual deliverable\n")
        (workspace / "unselected.txt").write_text("retained for review\n")
        return subprocess.CompletedProcess(
            ["fixture"], 0,
            json.dumps({"type": "text", "part": {"text": "Finished."}}) + "\n", "",
        )

    def adapter(self, runner=None, tasks=None):
        return LocalTaskAdapter(
            tasks or [self.task], spec=self.spec, base_harness=self.base,
            runner=runner or self.runner,
        )

    def test_manifest_resolves_paths_and_rejects_ambiguous_declarations(self):
        path = self.root / "tasks.json"
        task = {
            "id": "task-1", "domain": "engineering", "prompt": "Change input.txt.",
            "source_dir": "project", "deliverables": ["output/result.txt"],
        }
        path.write_text(json.dumps({"tasks": [task]}))
        loaded = load_tasks(path)
        self.assertEqual(loaded[0].source_dir, self.source.resolve())
        self.assertEqual(loaded[0].deliverables, ("output/result.txt",))
        path.write_text(json.dumps({"tasks": [task, task]}))
        with self.assertRaisesRegex(ValueError, "duplicate"):
            load_tasks(path)
        for field, value in (("id", "../escape"), ("deliverables", ["../private.txt"])):
            path.write_text(json.dumps({"tasks": [{**task, field: value}]}))
            with self.subTest(field=field), self.assertRaises(ValueError):
                load_tasks(path)

    def test_identity_helper_is_read_only_and_project_skills_are_preserved(self):
        skill = self.source / ".opencode/skills/repo_check/SKILL.md"
        skill.parent.mkdir(parents=True)
        skill.write_text("Repository-specific skill\n")
        before = sorted(path.relative_to(self.root).as_posix() for path in self.root.rglob("*"))
        expected = adapter_identity([self.task], self.base, runs_root=self.spec.runs_root)
        after = sorted(path.relative_to(self.root).as_posix() for path in self.root.rglob("*"))
        self.assertEqual(after, before)
        self.assertFalse(self.spec.runs_root.exists())
        adapter = self.adapter()
        self.assertEqual(adapter.identity(), expected)
        returned = adapter.identity()
        returned["tasks"][0]["id"] = "mutated-return-value"
        self.assertEqual(adapter.identity(), expected)
        snapshot_skill = adapter.task_files("task-1") / skill.relative_to(self.source)
        self.assertEqual(snapshot_skill.read_text(), skill.read_text())

    def test_case_collisions_are_rejected_at_admission_without_renaming(self):
        path = self.root / "tasks.json"
        for second in (
            replace(self.task, id="TASK-1", prompt="A different task."),
            replace(self.task, id="task-2", domain="Engineering"),
        ):
            with self.subTest(id=second.id, domain=second.domain):
                tasks = [self.task, second]
                path.write_text(json.dumps({"tasks": [{
                    "id": task.id, "domain": task.domain, "prompt": task.prompt,
                    "source_dir": str(task.source_dir), "deliverables": list(task.deliverables),
                } for task in tasks]}))
                with self.assertRaisesRegex(ValueError, "case-insensitive"):
                    load_tasks(path)
                with self.assertRaisesRegex(ValueError, "case-insensitive"):
                    adapter_identity(tasks, self.base, runs_root=self.spec.runs_root)
                with self.assertRaisesRegex(ValueError, "case-insensitive"):
                    self.adapter(tasks=tasks)
                self.assertFalse(self.spec.runs_root.exists())
                self.assertEqual(self.calls, [])

        tasks = [replace(self.task, id="Task-A"), replace(self.task, id="Task-B")]
        identity = adapter_identity(tasks, self.base, runs_root=self.spec.runs_root)
        self.assertEqual([task["id"] for task in identity["tasks"]], ["Task-A", "Task-B"])
        self.assertEqual([task["domain"] for task in identity["tasks"]], ["engineering", "engineering"])
        self.assertFalse(self.spec.runs_root.exists())

    def test_source_identity_excludes_runtime_but_detects_inputs_and_executable_mode(self):
        before = source_fingerprint(self.source)
        for directory in (".git", "node_modules", "output", "runs", "__pycache__"):
            (self.source / directory).mkdir()
            (self.source / directory / "ignored").write_text("runtime data")
        self.assertEqual(source_fingerprint(self.source), before)
        (self.source / "input.txt").chmod(0o755)
        executable = source_fingerprint(self.source)
        self.assertNotEqual(executable, before)
        (self.source / "input.txt").write_text("different\n")
        self.assertNotEqual(source_fingerprint(self.source), executable)

    def test_generated_project_metadata_is_omitted_without_following_links(self):
        before = adapter_identity([self.task], self.base, runs_root=self.spec.runs_root)
        external = self.root / "external-cache"
        external.mkdir()
        (external / "index.db").write_text("external tooling metadata\n")
        for name in (".codegraph", "Pods", "build"):
            metadata = self.source / name
            for kind in ("directory", "directory-link", "dangling-link"):
                with self.subTest(name=name, kind=kind):
                    if kind == "directory":
                        metadata.mkdir()
                        (metadata / "index.db").write_text("local tooling metadata\n")
                    else:
                        target = external if kind == "directory-link" else self.root / "missing-cache"
                        metadata.symlink_to(target, target_is_directory=True)
                    try:
                        adapter = self.adapter()
                        self.assertEqual(adapter.identity(), before)
                        snapshot = adapter.task_files("task-1")
                        self.assertFalse((snapshot / name).exists())
                        self.assertFalse((snapshot / name).is_symlink())
                        self.assertEqual((snapshot / "input.txt").read_text(), "original\n")
                        run = adapter.execute("task-1", None, "trial/generated-metadata")
                        cache = run / "workspace" / name
                        cache.mkdir(exist_ok=True)
                        (cache / "index.db").write_text(kind)
                        self.assertTrue(adapter.artifacts_intact(run))
                        self.assertEqual(adapter.execute("task-1", None, "trial/generated-metadata"), run)
                        self.assertEqual(len(self.calls), 1)
                        self.assertEqual(metadata.is_symlink(), kind != "directory")
                        self.assertEqual((external / "index.db").read_text(), "external tooling metadata\n")
                    finally:
                        if metadata.is_symlink():
                            metadata.unlink()
                        else:
                            shutil.rmtree(metadata)

    def test_binary_source_boundaries_cannot_reuse_a_stale_snapshot_and_output(self):
        # These bytes previously encoded the next file's path/mode delimiters.
        packed = b"first\x00tail.bin\x000\x00second"
        (self.source / "payload.bin").write_bytes(packed)

        def inspect_inputs(**kwargs):
            result = self.runner(**kwargs)
            workspace = kwargs["workspace"]
            tail = workspace / "tail.bin"
            (workspace / "output/result.txt").write_text(
                (workspace / "payload.bin").read_bytes().hex() + "|"
                + (tail.read_bytes().hex() if tail.is_file() else "missing")
            )
            return result

        adapter = self.adapter(runner=inspect_inputs)
        first = adapter.execute("task-1", None, "trial/binary-source")
        (self.source / "payload.bin").write_bytes(b"first")
        (self.source / "tail.bin").write_bytes(b"second")
        resumed = self.adapter(runner=inspect_inputs)
        second = resumed.execute("task-1", None, "trial/binary-source")
        self.assertNotEqual(first, second)
        self.assertNotEqual(adapter.identity(), resumed.identity())
        self.assertNotEqual(adapter.task_files("task-1"), resumed.task_files("task-1"))
        self.assertEqual((adapter.task_files("task-1") / "payload.bin").read_bytes(), packed)
        self.assertEqual((second / "workspace/tail.bin").read_bytes(), b"second")
        self.assertEqual(resumed.deliverable_files(second), {
            "output/result.txt": b"first".hex() + "|" + b"second".hex(),
        })
        self.assertEqual(resumed.execute("task-1", None, "trial/binary-source"), second)
        self.assertEqual(len(self.calls), 2)

    def test_snapshots_are_isolated_and_all_harness_components_reach_runner(self):
        for relative in (
            "guardrails.md", "LongTermMEMORY.md", "tool_descriptions/tool_guidance.md",
            "sub_agents/reviewer/AGENT.md", "skills/check/SKILL.md",
            "scripts/check.py", "plugin/check.ts",
        ):
            path = self.base / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("fixture for " + relative)
        before = adapter_identity([self.task], self.base, runs_root=self.spec.runs_root)
        adapter = self.adapter()
        (self.source / "input.txt").write_text("later project edit\n")
        self.assertNotEqual(
            before, adapter_identity([self.task], self.base, runs_root=self.spec.runs_root)
        )
        self.assertEqual((adapter.task_files("task-1") / "input.txt").read_text(), "original\n")
        run = adapter.execute("task-1", None, "local-oc-agg1/task-1/base1", timeout=17)
        workspace, harness, prompt, timeout = self.calls[0]
        self.assertEqual(workspace, run / "workspace")
        self.assertNotEqual(harness, self.base)
        self.assertEqual(
            tree.read_tree(self.surface, harness), tree.read_tree(self.surface, self.base)
        )
        self.assertEqual((prompt, timeout), (self.task.prompt, 17))
        self.assertEqual((self.source / "input.txt").read_text(), "later project edit\n")
        self.assertEqual((workspace / "unselected.txt").read_text(), "retained for review\n")
        self.assertEqual(
            adapter.deliverable_files(run), {"output/result.txt": "actual deliverable\n"}
        )
        self.assertTrue(adapter.delivered(run))
        self.assertIn("Finished.", adapter.trajectory(run, obs_trunc=50_000))
        self.assertIsNone(adapter.score(run, "task-1"))

    def test_resume_requires_intact_artifacts_and_workspace_and_preserves_attempts(self):
        adapter = self.adapter()
        first = adapter.execute("task-1", None, "trial/base1")
        self.assertEqual(adapter.execute("task-1", None, "trial/base1"), first)
        self.assertEqual(len(self.calls), 1)
        (first / "workspace/input.txt").write_text("changed after completion")
        self.assertFalse(adapter.artifacts_intact(first))
        second = adapter.execute("task-1", None, "trial/base1")
        self.assertNotEqual(first, second)
        self.assertTrue(first.is_dir())
        self.assertEqual(len(self.calls), 2)
        (second / "artifacts/output/result.txt").write_text("changed artifact")
        self.assertFalse(adapter.artifacts_intact(second))
        third = adapter.execute("task-1", None, "trial/base1")
        self.assertNotEqual(second, third)
        self.assertTrue(adapter.artifacts_intact(third))
        marker = third / ".adapt_complete"
        original_marker = marker.read_text()
        stale = json.loads(original_marker)
        stale["version"] = 0
        marker.write_text(json.dumps(stale))
        self.assertFalse(adapter.artifacts_intact(third))
        marker.write_text(original_marker)
        self.assertTrue(adapter.artifacts_intact(third))
        (third / "artifacts/output/result.txt").unlink()
        self.assertFalse(adapter.delivered(third))
        self.assertFalse(adapter.artifacts_intact(third))

    def test_binary_artifact_boundaries_cannot_hide_changed_output(self):
        packed = b"first\x00artifacts/output/tail.bin\x000\x00second"

        def binary_result(**kwargs):
            result = self.runner(**kwargs)
            (kwargs["workspace"] / "output/result.txt").write_bytes(packed)
            return result

        adapter = self.adapter(runner=binary_result)
        first = adapter.execute("task-1", None, "trial/binary-artifact")
        self.assertTrue(adapter.artifacts_intact(first))
        (first / "artifacts/output/result.txt").write_bytes(b"first")
        (first / "artifacts/output/tail.bin").write_bytes(b"second")
        second = adapter.execute("task-1", None, "trial/binary-artifact")
        self.assertFalse(adapter.artifacts_intact(first))
        self.assertNotEqual(first, second)
        self.assertTrue(adapter.artifacts_intact(second))
        self.assertEqual((first / "artifacts/output/result.txt").read_bytes(), b"first")
        self.assertEqual((second / "artifacts/output/result.txt").read_bytes(), packed)
        self.assertEqual(adapter.execute("task-1", None, "trial/binary-artifact"), second)
        self.assertEqual(len(self.calls), 2)

    def test_non_object_completion_markers_are_retried_without_losing_attempts(self):
        adapter = self.adapter()
        for index, value in enumerate((["corrupted"], "corrupted", 1, True, None, [])):
            with self.subTest(marker=value):
                count = len(self.calls)
                run_id = f"trial/marker-shape-{index}"
                first = adapter.execute("task-1", None, run_id)
                marker = first / ".adapt_complete"
                malformed = json.dumps(value)
                marker.write_text(malformed)
                second = adapter.execute("task-1", None, run_id)
                self.assertFalse(adapter.artifacts_intact(first))
                self.assertNotEqual(first, second)
                self.assertEqual(marker.read_text(), malformed)
                self.assertTrue(adapter.artifacts_intact(second))
                self.assertEqual(adapter.execute("task-1", None, run_id), second)
                self.assertEqual(len(self.calls), count + 2)

    def test_output_inside_project_is_excluded_and_identity_remains_stable(self):
        self.spec = replace(self.spec, runs_root=self.source / "experiment-results")
        self.base = self.spec.runs_root / "_base"
        tree.write_tree(self.surface, {"systemprompt.md": "Do the task.\n"}, self.base)
        adapter = self.adapter()
        identity = adapter.identity()
        self.assertFalse((adapter.task_files("task-1") / "experiment-results").exists())
        run = adapter.execute("task-1", None, "trial/base1")
        self.assertEqual(
            identity, adapter_identity([self.task], self.base, runs_root=self.spec.runs_root)
        )
        resumed = self.adapter()
        self.assertEqual(resumed.identity(), identity)
        self.assertEqual(resumed.execute("task-1", None, "trial/base1"), run)
        self.assertEqual(len(self.calls), 1)

    def test_changed_candidate_harness_is_not_reused(self):
        adapter = self.adapter()
        candidate = self.root / "candidate"
        tree.write_tree(self.surface, tree.read_tree(self.surface, self.base), candidate)
        first = adapter.execute("task-1", candidate, "trial/inv1")
        (candidate / "systemprompt.md").write_text("A different experimental system prompt.\n")
        second = adapter.execute("task-1", candidate, "trial/inv1")
        self.assertNotEqual(first, second)
        self.assertEqual(len(self.calls), 2)

    def test_failed_process_keeps_partial_outputs_and_retries_in_a_new_attempt(self):
        def fail(**kwargs):
            completed = self.runner(**kwargs)
            return subprocess.CompletedProcess(
                completed.args, 7, completed.stdout, "fixture failure"
            )

        adapter = self.adapter(runner=fail)
        with self.assertRaises(subprocess.CalledProcessError):
            adapter.execute("task-1", None, "trial/base1")
        failed = self.calls[0][0].parent
        self.assertFalse(adapter.delivered(failed))
        self.assertFalse(adapter.artifacts_intact(failed))
        self.assertEqual(
            (failed / "workspace/output/result.txt").read_text(), "actual deliverable\n"
        )
        self.assertIn("fixture failure", (failed / "stderr.txt").read_text())
        recovered = self.adapter().execute("task-1", None, "trial/base1")
        self.assertNotEqual(failed, recovered)
        self.assertTrue(adapter.delivered(recovered))

    def test_regression_zero_exit_error_payload_is_failed_and_never_cached(self):
        for declarations in (self.task.deliverables, ()):
            for payload in (
                {"name": "APIError", "data": {"message": "provider request failed"}},
                {},
            ):
                with self.subTest(deliverables=declarations, payload=payload):
                    def failed_payload(**kwargs):
                        completed = self.runner(**kwargs)
                        event = json.dumps({"type": "error", "error": payload})
                        return subprocess.CompletedProcess(
                            completed.args, 0, completed.stdout + event + "\n", ""
                        )

                    task = replace(self.task, deliverables=declarations)
                    adapter = self.adapter(runner=failed_payload, tasks=[task])
                    run_id = f"trial/stream-error-{len(self.calls)}"
                    attempts = []
                    for _ in range(2):
                        with self.assertRaises(RuntimeError):
                            adapter.execute("task-1", None, run_id)
                        run = self.calls[-1][0].parent
                        attempts.append(run)
                        status = json.loads((run / "result.json").read_text())
                        self.assertEqual(status["returncode"], 0)
                        self.assertTrue(status["error"])
                        if payload:
                            self.assertIn("provider request failed", status["error"])
                        self.assertFalse(adapter.delivered(run))
                        self.assertFalse(adapter.artifacts_intact(run))
                        self.assertEqual(adapter.deliverable_files(run), {})
                        self.assertFalse((run / ".adapt_complete").exists())
                        self.assertFalse((run / "artifacts").exists())
                        self.assertTrue((run / "workspace/output/result.txt").is_file())
                    self.assertNotEqual(*attempts)

    def test_recovered_tool_error_does_not_fail_successful_rollout(self):
        def recovered(**kwargs):
            completed = self.runner(**kwargs)
            event = json.dumps({
                "type": "tool_use", "part": {
                    "type": "tool", "tool": "read",
                    "state": {"status": "error", "error": "missing optional file"},
                },
            })
            return subprocess.CompletedProcess(
                completed.args, 0, event + "\n" + completed.stdout, ""
            )

        adapter = self.adapter(runner=recovered)
        run = adapter.execute("task-1", None, "trial/recovered-tool")
        self.assertTrue(adapter.delivered(run))
        self.assertTrue(adapter.artifacts_intact(run))

    def render_helpers(self, *, workspace, harness_dir, prompt, timeout):
        from harness2.benchmarks.jobbench import render_opencode_tree

        self.calls.append((workspace, harness_dir, prompt, timeout))
        with tempfile.TemporaryDirectory() as temporary:
            rendered = Path(temporary) / "rendered"
            render_opencode_tree(harness_dir, rendered, {})
            shutil.copytree(rendered / "scripts", workspace / "scripts", dirs_exist_ok=True)
        return subprocess.CompletedProcess(["fixture"], 0, "", "")

    def test_regression_installed_helpers_do_not_satisfy_directory_deliverable(self):
        (self.base / "scripts/helper.py").write_text('print("harness helper")\n')
        task = replace(self.task, deliverables=("scripts",))
        adapter = self.adapter(runner=self.render_helpers, tasks=[task])
        first = adapter.execute("task-1", None, "trial/helpers-only")
        self.assertTrue((first / "workspace/scripts/helper.py").is_file())
        self.assertFalse(adapter.delivered(first))
        self.assertFalse(adapter.artifacts_intact(first))
        self.assertEqual(adapter.deliverable_files(first), {})
        self.assertNotEqual(adapter.execute("task-1", None, "trial/helpers-only"), first)

    def test_helper_exclusions_preserve_task_owned_and_noninstalled_scripts(self):
        scripts = self.source / "scripts"
        scripts.mkdir()
        (scripts / "existing.py").write_text('print("task-owned")\n')
        (scripts / "task_only.py").write_text('print("also task-owned")\n')
        (self.base / "scripts/existing.py").write_bytes((scripts / "existing.py").read_bytes())
        (self.base / "scripts/helper.py").write_text('print("harness helper")\n')
        # The pinned renderer skips underscore-prefixed helpers.
        (self.base / "scripts/_internal.py").write_text('print("not installed")\n')

        def produce(**kwargs):
            result = self.render_helpers(**kwargs)
            (kwargs["workspace"] / "scripts/existing.py").write_text('print("updated task script")\n')
            (kwargs["workspace"] / "scripts/new.py").write_text('print("new task script")\n')
            (kwargs["workspace"] / "scripts/_internal.py").write_text('print("task script, not a helper")\n')
            return result

        task = replace(self.task, deliverables=("scripts",))
        adapter = self.adapter(runner=produce, tasks=[task])
        run = adapter.execute("task-1", None, "trial/scripts")
        self.assertEqual(set(adapter.deliverable_files(run)), {
            "scripts/existing.py", "scripts/task_only.py", "scripts/new.py", "scripts/_internal.py",
        })
        self.assertTrue(adapter.artifacts_intact(run))
        self.assertEqual((scripts / "existing.py").read_text(), 'print("task-owned")\n')

    def test_regression_build_caches_and_workspace_links_preserve_meaningful_resume(self):
        external = self.root / "external.txt"
        external.write_text("outside workspace")

        def build(**kwargs):
            result = self.runner(**kwargs)
            workspace = kwargs["workspace"]
            for directory in ("node_modules/.bin", ".git/objects"):
                (workspace / directory).mkdir(parents=True)
            (workspace / "node_modules/.bin/tool").symlink_to(external)
            (workspace / "node_modules/dependency").write_text("installed package")
            (workspace / ".git/objects/object").write_text("repository metadata")
            (workspace / "optional-input").symlink_to(external)
            return result

        adapter = self.adapter(runner=build)
        run = adapter.execute("task-1", None, "trial/build")
        self.assertTrue(adapter.delivered(run))
        self.assertTrue(adapter.artifacts_intact(run))
        (run / "workspace/node_modules/dependency").write_text("changed disposable dependency")
        (run / "workspace/.git/objects/object").write_text("changed repository metadata")
        external.write_text("changed outside target must not be followed")
        self.assertTrue(adapter.artifacts_intact(run))
        self.assertEqual(adapter.execute("task-1", None, "trial/build"), run)
        self.assertEqual(len(self.calls), 1)
        link = run / "workspace/optional-input"
        link.unlink()
        link.symlink_to("input.txt")
        self.assertFalse(adapter.artifacts_intact(run))
        link.unlink()
        link.symlink_to(external)
        self.assertTrue(adapter.artifacts_intact(run))
        (run / "stdout.jsonl").write_text("tampered log")
        self.assertFalse(adapter.artifacts_intact(run))

    def test_timeout_and_incomplete_deliverables_cannot_be_reused(self):
        def timeout(**kwargs):
            self.runner(**kwargs)
            raise subprocess.TimeoutExpired(["fixture"], 1, output="partial", stderr="timed out")

        adapter = self.adapter(runner=timeout)
        with self.assertRaises(subprocess.TimeoutExpired):
            adapter.execute("task-1", None, "trial/timeout")
        failed = self.calls[0][0].parent
        self.assertFalse(adapter.delivered(failed))
        self.assertEqual((failed / "stdout.jsonl").read_text(), "partial")

        def incomplete(**kwargs):
            self.calls.append((kwargs["workspace"], kwargs["harness_dir"], "", 0))
            return subprocess.CompletedProcess(
                ["fixture"], 0, '{"type":"text","part":{"text":"done"}}', ""
            )

        adapter = self.adapter(runner=incomplete)
        first = adapter.execute("task-1", None, "trial/incomplete")
        self.assertFalse(adapter.delivered(first))
        self.assertEqual(adapter.deliverable_files(first), {})
        self.assertNotEqual(adapter.execute("task-1", None, "trial/incomplete"), first)

    def test_explicit_empty_code_file_is_delivered_and_reused(self):
        def package(**kwargs):
            result = self.runner(**kwargs)
            workspace = kwargs["workspace"]
            (workspace / "pkg").mkdir()
            (workspace / "pkg/__init__.py").touch()
            (workspace / "pkg/core.py").write_text("VALUE = 42\n")
            (workspace / "output/answer.md").write_text("Created and checked the package.\n")
            return result

        for declarations in (
            ("pkg/__init__.py",),
            ("pkg/__init__.py", "pkg/core.py", "output/answer.md"),
        ):
            with self.subTest(deliverables=declarations):
                adapter = self.adapter(runner=package, tasks=[replace(self.task, deliverables=declarations)])
                count = len(self.calls)
                run_id = f"trial/empty-code-{count}"
                first = adapter.execute("task-1", None, run_id)
                self.assertTrue(adapter.delivered(first))
                self.assertTrue(adapter.artifacts_intact(first))
                self.assertEqual(adapter.deliverable_files(first)["pkg/__init__.py"], "")
                self.assertEqual(adapter.execute("task-1", None, run_id), first)
                self.assertEqual(len(self.calls), count + 1)

    def test_blank_default_and_stream_answers_are_not_delivered_or_reused(self):
        for declarations in (("output/answer.md",), ()):
            for body in ("", " \n\t"):
                with self.subTest(deliverables=declarations, body=body):
                    def blank_answer(**kwargs):
                        result = self.runner(**kwargs)
                        (kwargs["workspace"] / "output/answer.md").write_text(body)
                        stdout = result.stdout if declarations else json.dumps({"type": "text", "part": {"text": body}})
                        return subprocess.CompletedProcess(result.args, 0, stdout, "")

                    adapter = self.adapter(runner=blank_answer, tasks=[replace(self.task, deliverables=declarations)])
                    run_id = f"trial/blank-answer-{len(self.calls)}"
                    first = adapter.execute("task-1", None, run_id)
                    self.assertFalse(adapter.delivered(first))
                    self.assertFalse(adapter.artifacts_intact(first))
                    self.assertFalse((first / ".adapt_complete").exists())
                    self.assertNotEqual(adapter.execute("task-1", None, run_id), first)

    def test_source_symlinks_snapshot_tampering_and_run_path_escape_are_rejected(self):
        (self.source / "escape").symlink_to(self.root)
        with self.assertRaisesRegex(ValueError, "symlink"):
            self.adapter()
        (self.source / "escape").unlink()
        adapter = self.adapter()
        with self.assertRaises(ValueError):
            adapter.execute("task-1", None, "../outside")
        (adapter.task_files("task-1") / "input.txt").write_text("mutated snapshot")
        with self.assertRaisesRegex(ValueError, "snapshot"):
            adapter.execute("task-1", None, "trial/base1")
        self.assertEqual(self.calls, [])

    def test_output_symlink_is_not_followed(self):
        def symlink(**kwargs):
            workspace = kwargs["workspace"]
            (workspace / "output").mkdir()
            (workspace / "output/result.txt").symlink_to(self.source / "input.txt")
            return subprocess.CompletedProcess(["fixture"], 0, "done", "")

        adapter = self.adapter(runner=symlink)
        with self.assertRaisesRegex(ValueError, "symlink"):
            adapter.execute("task-1", None, "trial/base1")
        self.assertEqual((self.source / "input.txt").read_text(), "original\n")

    def test_no_declarations_use_actual_assistant_text(self):
        task = LocalTask("task-1", "engineering", "Explain the change.", self.source)
        adapter = self.adapter(tasks=[task])
        run = adapter.execute("task-1", None, "trial/base1")
        self.assertEqual(adapter.deliverable_files(run), {"answer.md": "Finished."})
        self.assertTrue(adapter.delivered(run))

    def test_real_upstream_scheduler_and_demo_proposer_use_the_local_adapter(self):
        (self.source / "ledger.csv").write_text("amount\n100.25\n-20.10\n5.00\n")
        (self.base / "scripts/summarize.py").write_text(BASE_SCRIPT)
        task = LocalTask(
            "ledger-1", "accounting", "Sum every signed amount in ledger.csv.",
            self.source, ("answer.txt",),
        )
        calls = []

        def ledger_runner(*, workspace, harness_dir, prompt, timeout):
            calls.append(workspace)
            result = subprocess.run(
                [
                    sys.executable, str(harness_dir / "scripts/summarize.py"),
                    str(workspace / "ledger.csv"),
                ],
                capture_output=True, text=True, timeout=timeout, check=True,
            )
            (workspace / "answer.txt").write_text(result.stdout)
            return subprocess.CompletedProcess(
                result.args, 0,
                json.dumps({"type": "text", "part": {"text": result.stdout}}), "",
            )

        adapter = self.adapter(runner=ledger_runner, tasks=[task])
        proposer = DemoProposer(self.spec.channels["proposer"])
        kwargs = dict(
            adapter=adapter, prop=proposer, runs_root=self.spec.runs_root / "adapt",
            library_root=self.root / "library",
        )
        result = schedule.run_domain("accounting", ["ledger-1"], 2, **kwargs)
        self.assertEqual((result["done"], result["failed"]), (1, 0))
        summary = json.loads(
            (self.spec.runs_root / "adapt/local-oc-agg2/ledger-1/summary.json").read_text()
        )
        for mode in ("agg", "seq"):
            ledger = summary["modes"][mode]["ledger"]
            self.assertEqual((ledger["R"], ledger["P"]), (8, 6))
            chosen = Path(summary["selections"][mode]["chosen_run_dir"])
            self.assertEqual(adapter.deliverable_files(chosen), {"answer.txt": "Total: 85.15\n"})
            self.assertTrue(summary["selections"][mode]["experience"])
        self.assertEqual(len(calls), 14)
        resumed = schedule.run_domain("accounting", ["ledger-1"], 2, **kwargs)
        self.assertEqual(resumed["tasks"][0]["status"], "skipped")
        self.assertEqual(len(calls), 14)


if __name__ == "__main__":
    unittest.main()
