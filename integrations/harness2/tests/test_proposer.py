import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from harness2.core.proposer import Proposer, ProposerError
from harness2.core.spec import ChannelSpec
from opencode_harness2.proposer import OpenCodeProposer


class FakeExecutor:
    def __init__(self, result, answer=""):
        self.result = result
        self.answer = answer
        self.calls = []

    def run(self, workspace, prompt, model, **options):
        self.calls.append((prompt, model, options, (workspace / "MISSION.md").read_bytes()))
        if self.answer:
            (workspace / "output/answer.md").write_text(self.answer)
        return self.result


class ProposerParityTests(unittest.TestCase):
    def test_transport_preserves_upstream_mission_answer_cost_and_error(self):
        events = "\n".join(json.dumps(event) for event in [
            {"type": "text", "part": {"text": "final text"}},
            {"type": "step_finish", "part": {"cost": 0.125}},
        ])
        for result, answer in [
            (subprocess.CompletedProcess([], 0, events, ""), ""),
            (subprocess.CompletedProcess([], 0, events, ""), "saved answer\n"),
            (subprocess.CompletedProcess([], 7, "", "service unavailable"), ""),
            (subprocess.CompletedProcess([], 0, "", ""), ""),
        ]:
            with self.subTest(answer=answer, rc=result.returncode), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                old_dir = root / "old"
                old_dir.mkdir()
                new_dir = root / "new"
                new_dir.mkdir()
                spec = ChannelSpec("opencode", "fixture/model", steps=23, timeout=45)
                executor = FakeExecutor(result, answer)
                old = Proposer(spec)
                new = OpenCodeProposer(spec, executor=executor)
                captured = []

                def original_transport(command, **kwargs):
                    captured.append(command)
                    if answer:
                        (old_dir / "output/answer.md").write_text(answer)
                    return result

                with patch("harness2.core.proposer._opencode_dir", return_value=root), patch("harness2.core.proposer.subprocess.run", side_effect=original_transport):
                    expected = old._opencode(old_dir, "task instruction\n", "stable system", 45)
                actual = new._opencode(new_dir, "task instruction\n", "stable system", 45)
                self.assertEqual(actual, expected)
                self.assertEqual((old_dir / "MISSION.md").read_bytes(), executor.calls[0][3])
                self.assertEqual(captured[0][captured[0].index("run", 2) + 1], executor.calls[0][0])
                self.assertEqual(executor.calls[0][2]["steps"], 23)
                self.assertEqual(executor.calls[0][2]["timeout"], 45)

    def test_session_cache_and_harvest_are_original_methods(self):
        self.assertIs(OpenCodeProposer.call, Proposer.call)
        self.assertIs(OpenCodeProposer._cached, Proposer._cached)
        self.assertIs(OpenCodeProposer._harvest, Proposer._harvest)
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            context = root / "context"
            (context / "harness").mkdir(parents=True)
            (context / "harness/systemprompt.md").write_text("original")

            class EditingExecutor(FakeExecutor):
                def run(self, workspace, prompt, model, **options):
                    (workspace / "context/harness/systemprompt.md").write_text("evolved")
                    return super().run(workspace, prompt, model, **options)

            executor = EditingExecutor(subprocess.CompletedProcess([], 0, "", ""), "complete")
            proposer = OpenCodeProposer(ChannelSpec("opencode", "fixture/model"), executor=executor, audit_dir=root / "audit")
            first = proposer.call("modify harness", context, "case", harvest="context/harness")
            second = proposer.call("modify harness", context, "case", harvest="context/harness")
            self.assertTrue(first.ok)
            self.assertTrue(second.cached)
            self.assertEqual(len(executor.calls), 1)
            self.assertEqual((first.workspace / "systemprompt.md").read_text(), "evolved")
            self.assertEqual((context / "harness/systemprompt.md").read_text(), "original")

    def test_failed_sessions_with_answers_are_not_accepted_or_cached(self):
        for returncode, error_event in (
            (0, {"type": "error", "error": {"name": "APIError", "data": {"message": "connection reset"}}}),
            (0, {"type": "error", "error": {}}),
            (7, None),
        ):
            for answer in ("", "partial saved answer"):
                with self.subTest(returncode=returncode, error=error_event, answer=answer), tempfile.TemporaryDirectory() as temporary:
                    events = [
                        {"type": "text", "part": {"text": "partial final text"}},
                        {"type": "step_finish", "part": {"cost": 0.125}},
                    ]
                    if error_event is not None:
                        events.append(error_event)
                    executor = FakeExecutor(subprocess.CompletedProcess(
                        [], returncode, "\n".join(json.dumps(event) for event in events), "transport failed",
                    ), answer)
                    proposer = OpenCodeProposer(
                        ChannelSpec("opencode", "fixture/model"), executor=executor,
                        audit_dir=Path(temporary) / "audit",
                    )
                    for _ in range(2):
                        with self.assertRaises(ProposerError) as failure:
                            proposer.call("finish the proposal", None, "failed-session", max_attempts=1)
                        self.assertEqual(failure.exception.attempts, 1)
                        self.assertEqual(failure.exception.cost_usd, 0.125)
                    self.assertEqual(len(executor.calls), 2)
                    self.assertTrue(all(not reply.ok and not reply.cached for reply in proposer._calls))
                    for response in proposer.audit_dir.glob("*.response.md"):
                        self.assertEqual(response.read_text(), "")

    def test_failed_transport_uses_original_retry_cost_and_cache_behavior(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            events = "\n".join(json.dumps(event) for event in [
                {"type": "text", "part": {"text": "partial reply"}},
                {"type": "step_finish", "part": {"cost": 0.125}},
                {"type": "error", "error": {"name": "APIError"}},
            ])

            class RecoveringExecutor(FakeExecutor):
                def run(self, workspace, prompt, model, **options):
                    failed = super().run(workspace, prompt, model, **options)
                    if len(self.calls) == 1:
                        return failed
                    (workspace / "output/answer.md").write_text("verified answer")
                    recovered = "\n".join(json.dumps(event) for event in [
                        {"type": "tool_use", "part": {"type": "tool", "state": {"status": "error", "error": "recovered tool failure"}}},
                        {"type": "text", "part": {"text": "verified answer"}},
                        {"type": "step_finish", "part": {"cost": 0.25}},
                    ])
                    return subprocess.CompletedProcess([], 0, recovered, "")

            executor = RecoveringExecutor(subprocess.CompletedProcess([], 0, events, ""), "partial saved answer")
            proposer = OpenCodeProposer(
                ChannelSpec("opencode", "fixture/model"), executor=executor,
                audit_dir=root / "audit",
            )
            with patch("harness2.core.proposer.time.sleep"):
                first = proposer.call("finish the proposal", None, "retry-session")
            self.assertTrue(first.ok)
            self.assertFalse(first.cached)
            self.assertEqual(first.text, "verified answer")
            self.assertEqual(first.attempts, 2)
            self.assertEqual(first.cost_usd, 0.375)
            second = proposer.call("finish the proposal", None, "retry-session")
            self.assertTrue(second.cached)
            self.assertEqual(second.text, first.text)
            self.assertEqual(second.cost_usd, 0.0)
            self.assertEqual(len(executor.calls), 2)

    def test_timeout_cost_accumulates_without_accepting_or_caching_partial_answers(self):
        events = "\n".join(json.dumps(event) for event in [
            {"type": "step_finish", "part": {"cost": 0.004}},
            {"type": "step_finish", "part": {"cost": 0.008}},
            {"type": "text", "part": {"text": "partial reply"}},
        ]) + '\n{"type":"step_finish","part":{"cost":'

        class TimingOutExecutor(FakeExecutor):
            def run(self, workspace, prompt, model, **options):
                result = super().run(workspace, prompt, model, **options)
                raise subprocess.TimeoutExpired(
                    result.args, options["timeout"], output=result.stdout, stderr="fixture timeout",
                )

        for output in (events, events.encode(), None):
            with self.subTest(output_type=type(output).__name__), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                context = root / "context"
                (context / "harness").mkdir(parents=True)
                (context / "harness/systemprompt.md").write_text("original")
                executor = TimingOutExecutor(subprocess.CompletedProcess([], 0, output, ""), "partial saved answer")
                proposer = OpenCodeProposer(
                    ChannelSpec("opencode", "fixture/model", timeout=240), executor=executor,
                    audit_dir=root / "audit",
                )
                cost = 0.012 if output is not None else 0.0
                with patch("harness2.core.proposer.time.sleep") as sleep:
                    with self.assertRaises(ProposerError) as failure:
                        proposer.call("finish the proposal", context, "timeout-session", harvest="context/harness")
                sleep.assert_called_once_with(10)
                self.assertEqual(len(executor.calls), 2)
                self.assertEqual(failure.exception.attempts, 2)
                self.assertAlmostEqual(failure.exception.cost_usd, cost * 2, places=6)
                self.assertFalse(proposer._calls[-1].ok)
                self.assertFalse(proposer._calls[-1].cached)
                self.assertIsNone(proposer._calls[-1].workspace)
                metadata = json.loads(next(proposer.audit_dir.glob("*.meta.json")).read_text())
                self.assertEqual(metadata["attempts"], 2)
                self.assertEqual(metadata["error"], "timeout after 240s")
                self.assertFalse(metadata["ok"])
                self.assertAlmostEqual(metadata["cost_usd"], cost * 2, places=6)
                self.assertEqual(next(proposer.audit_dir.glob("*.response.md")).read_text(), "")
                self.assertEqual(list(proposer.audit_dir.glob("*.workspace")), [])
                with self.assertRaises(ProposerError) as repeated:
                    proposer.call("finish the proposal", context, "timeout-session", harvest="context/harness", max_attempts=1)
                self.assertEqual(len(executor.calls), 3)
                self.assertEqual(repeated.exception.attempts, 1)
                self.assertAlmostEqual(repeated.exception.cost_usd, cost, places=6)

    def test_timeout_then_recovery_preserves_total_cost_and_success_cache(self):
        events = "\n".join(json.dumps(event) for event in [
            {"type": "step_finish", "part": {"cost": 0.012}},
            {"type": "text", "part": {"text": "partial reply"}},
        ])

        class RecoveringExecutor(FakeExecutor):
            def run(self, workspace, prompt, model, **options):
                result = super().run(workspace, prompt, model, **options)
                if len(self.calls) == 1:
                    raise subprocess.TimeoutExpired(result.args, options["timeout"], output=result.stdout)
                (workspace / "output/answer.md").write_text("verified answer")
                return subprocess.CompletedProcess([], 0, json.dumps({"type": "step_finish", "part": {"cost": 0.25}}), "")

        for output in (events, events.encode()):
            with self.subTest(output_type=type(output).__name__), tempfile.TemporaryDirectory() as temporary:
                executor = RecoveringExecutor(subprocess.CompletedProcess([], 0, output, ""), "partial saved answer")
                proposer = OpenCodeProposer(
                    ChannelSpec("opencode", "fixture/model", timeout=240), executor=executor,
                    audit_dir=Path(temporary) / "audit",
                )
                with patch("harness2.core.proposer.time.sleep") as sleep:
                    first = proposer.call("finish the proposal", None, "timeout-recovery")
                sleep.assert_called_once_with(10)
                self.assertTrue(first.ok)
                self.assertFalse(first.cached)
                self.assertEqual(first.text, "verified answer")
                self.assertEqual(first.attempts, 2)
                self.assertAlmostEqual(first.cost_usd, 0.262, places=6)
                metadata = json.loads(next(proposer.audit_dir.glob("*.meta.json")).read_text())
                self.assertTrue(metadata["ok"])
                self.assertEqual(metadata["attempts"], 2)
                self.assertAlmostEqual(metadata["cost_usd"], 0.262, places=6)
                second = proposer.call("finish the proposal", None, "timeout-recovery")
                self.assertTrue(second.cached)
                self.assertEqual(second.text, "verified answer")
                self.assertEqual(second.cost_usd, 0.0)
                self.assertEqual(len(executor.calls), 2)


if __name__ == "__main__":
    unittest.main()
