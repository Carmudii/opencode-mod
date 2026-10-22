from __future__ import annotations

import contextlib
import hashlib
import io
import json
import os
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from opencode_harness2.executor import OpenCodeExecutor, UnsupportedHarnessPlugin, _stop_group, materialise_harness


PROBE = r'''
import json, os, pathlib, stat, sys
root = pathlib.Path(os.environ["OPENCODE_CONFIG"])
config = json.loads(root.read_text())
private = pathlib.Path(os.environ["OPENCODE_CONFIG_DIR"])
assert config["provider"]["selected"]["options"]["apiKey"] == "credential-never-print"
assert "discarded" not in config["provider"]
assert not any(key in config for key in ("mcp", "plugin", "agent", "instructions"))
print(json.dumps({
    "argv": sys.argv[1:], "cwd": os.getcwd(), "prompt": sys.stdin.read(),
    "env": {key: os.environ.get(key) for key in (
        "PWD", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_DB",
        "OPENCODE_CONFIG_PROJECT_DISABLE", "OPENCODE_TEST_HOME", "TMPDIR",
        "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME",
        "OPENCODE_CONFIG_CONTENT", "OPENCODE_CLI_CONFIG_CONTENT", "OPENCODE_SIMULATE",
        "OPENCODE_PERMISSION", "OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX",
        "GOOGLE_CLOUD_PROJECT", "KEEP_UPSTREAM", "HARNESS_FIXTURE_ENV")},
    "mode": stat.S_IMODE(root.stat().st_mode),
    "config_keys": sorted(config), "models": sorted(config["provider"]["selected"]["models"]),
    "output_limit": config["provider"]["selected"]["models"]["model"]["limit"]["output"],
    "steps": config["agents"]["build"]["steps"], "permissions": config["permissions"],
    "private_files": sorted(str(item.relative_to(private)) for item in private.rglob("*") if item.is_file()),
}))
print("fixture-stderr", file=sys.stderr)
'''


class ProviderReferenceChecks:
    def test_referenced_credentials_survive_proposer_environment_filtering(self):
        from harness2.core.proposer import Proposer
        from harness2.core.spec import ChannelSpec

        provider = self.source["provider"]["selected"]
        provider["env"] = ["ANTHROPIC_AUTH_TOKEN", "HARNESS2_ABSENT_ALTERNATIVE"]
        provider["options"]["apiKey"] = "{env:ANTHROPIC_API_KEY}"
        self.write_config()
        before = self.config_file.read_bytes()
        code = r'''
import hashlib, json, os, pathlib
config = json.loads(pathlib.Path(os.environ["OPENCODE_CONFIG"]).read_text())
def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()
print(json.dumps({
    "key": digest(config["provider"]["selected"]["options"]["apiKey"]),
    "alternative": digest(os.environ.get("ANTHROPIC_AUTH_TOKEN", "")),
    "missing_alternative": "HARNESS2_ABSENT_ALTERNATIVE" in os.environ,
    "unrelated": "ANTHROPIC_BASE_URL" in os.environ,
}))
'''
        ambient = {
            "ANTHROPIC_API_KEY": "synthetic-reference-key",
            "ANTHROPIC_AUTH_TOKEN": "synthetic-alternative-key",
            "ANTHROPIC_BASE_URL": "https://unrelated.invalid",
        }
        with patch.dict(os.environ, ambient):
            os.environ.pop("HARNESS2_ABSENT_ALTERNATIVE", None)
            filtered = Proposer(ChannelSpec("opencode", "selected/model")).env()
            self.assertNotIn("ANTHROPIC_API_KEY", filtered)
            for role, inherited, expected in (
                ("solver", None, ambient["ANTHROPIC_API_KEY"]),
                ("proposer", filtered, ambient["ANTHROPIC_API_KEY"]),
                ("selector", {**filtered, "ANTHROPIC_API_KEY": "explicit-reference-key"}, "explicit-reference-key"),
            ):
                with self.subTest(role=role):
                    result = self.executor(code).run(
                        self.workspace, "prompt", "selected/model", timeout=10, steps=3, env=inherited
                    )
                    self.assertEqual(result.returncode, 0, result.stderr)
                    record = json.loads(result.stdout)
                    self.assertEqual(record["key"], hashlib.sha256(expected.encode()).hexdigest())
                    self.assertEqual(record["alternative"], hashlib.sha256(ambient["ANTHROPIC_AUTH_TOKEN"].encode()).hexdigest())
                    self.assertFalse(record["missing_alternative"])
                    self.assertEqual(record["unrelated"], role == "solver")
                    for credential in (*ambient.values(), "explicit-reference-key"):
                        self.assertNotIn(credential, result.stdout + result.stderr)
            with self.assertRaisesRegex(ValueError, "ANTHROPIC_API_KEY"):
                self.executor(code).run(
                    self.workspace, "prompt", "selected/model", timeout=10, steps=3,
                    env={**filtered, "ANTHROPIC_API_KEY": ""},
                )
        self.assertEqual(self.config_file.read_bytes(), before)

    def test_private_json_resolves_quoted_references_without_recursive_expansion(self):
        header = 'quoted "header"\nnext\\line Ω {file:/must-not-read} {env:UNDECLARED}'
        certificate = 'quoted "certificate"\n{env:UNDECLARED} {file:/must-not-read}'
        (self.root / "cert.txt").write_text(certificate + "\n", encoding="utf-8")
        self.source["provider"]["selected"]["options"].update(
            header="{env:HARNESS2_QUOTED_HEADER}", certificate="prefix:{file:cert.txt}:suffix"
        )
        self.write_config()
        code = r'''
import hashlib, json, os, pathlib, re
raw = pathlib.Path(os.environ["OPENCODE_CONFIG"]).read_text()
config = json.loads(raw)
options = config["provider"]["selected"]["options"]
assert options["apiKey"] == "credential-never-print"
print(json.dumps({
    "header": hashlib.sha256(options["header"].encode()).hexdigest(),
    "certificate": hashlib.sha256(options["certificate"].encode()).hexdigest(),
    "expandable": bool(re.search(r"\{(?:env|file):", raw)),
}))
'''
        result = self.executor(code).run(
            self.workspace, "prompt", "selected/model", timeout=10, steps=3,
            env={"HARNESS2_QUOTED_HEADER": header},
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        record = json.loads(result.stdout)
        self.assertEqual(record["header"], hashlib.sha256(header.encode()).hexdigest())
        self.assertEqual(record["certificate"], hashlib.sha256(f"prefix:{certificate}:suffix".encode()).hexdigest())
        self.assertFalse(record["expandable"])
        for credential in ("credential-never-print", header, certificate):
            self.assertNotIn(credential, result.stdout + result.stderr)


class GroupCleanupTests(unittest.TestCase):
    def test_owner_exiting_after_initial_poll_is_reaped_during_signal_retry(self):
        with tempfile.TemporaryDirectory(prefix="harness2-group-race-") as temporary:
            gate = Path(temporary) / "exit-now"
            code = "import pathlib,sys,time\ngate=pathlib.Path(sys.argv[1])\nwhile not gate.exists(): time.sleep(.002)\nprint('completed')\n"
            process = subprocess.Popen([sys.executable, "-c", code, str(gate)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True)
            original_poll = process.poll

            def poll_then_release():
                result = original_poll()
                if gate.exists():
                    return result
                self.assertIsNone(result)
                gate.touch()
                deadline = time.monotonic() + 3
                while _running(process.pid) and time.monotonic() < deadline:
                    time.sleep(0.01)
                self.assertFalse(_running(process.pid))
                self.assertIsNone(process.returncode)
                return result

            try:
                with patch.object(process, "poll", side_effect=poll_then_release):
                    self.assertEqual(_stop_group(process), ("completed\n", ""))
                self.assertEqual(process.returncode, 0)
            finally:
                gate.touch()
                process.communicate(timeout=3)

    def test_exited_unreaped_owner_retains_output(self):
        process = subprocess.Popen([sys.executable, "-c", "print('completed')"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True)
        try:
            deadline = time.monotonic() + 3
            while _running(process.pid) and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertFalse(_running(process.pid))
            self.assertIsNone(process.returncode)
            self.assertEqual(_stop_group(process), ("completed\n", ""))
        finally:
            process.communicate(timeout=3)

    def test_disappearing_darwin_group_preserves_captured_result(self):
        process = subprocess.Popen([sys.executable, "-c", "print('completed')"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True)
        original = process.communicate(timeout=3)
        with patch("sys.platform", "darwin"), patch("opencode_harness2.executor.os.killpg", side_effect=[None, PermissionError(), ProcessLookupError()]):
            self.assertEqual(_stop_group(process), original)

    def test_persistent_signal_permission_error_is_not_hidden(self):
        process = subprocess.Popen([sys.executable, "-c", "pass"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True)
        process.communicate(timeout=3)
        started = time.monotonic()
        with patch("sys.platform", "darwin"), patch("opencode_harness2.executor.os.killpg", side_effect=PermissionError()), self.assertRaises(PermissionError):
            _stop_group(process)
        self.assertLess(time.monotonic() - started, 1)


class ProcessLifecycleChecks:
    def test_normal_and_nonzero_exit_clean_owned_group_only(self):
        unrelated = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"], start_new_session=True)
        try:
            for exit_code in (0, 7):
                with self.subTest(exit_code=exit_code):
                    ready = self.root / f"child-ready-{exit_code}"
                    record_path = self.root / f"processes-{exit_code}.json"
                    child_code = f"import pathlib,signal,time; signal.signal(signal.SIGTERM,signal.SIG_IGN); pathlib.Path({str(ready)!r}).touch(); time.sleep(30)"
                    code = f'''import json,os,pathlib,subprocess,sys,time
child = subprocess.Popen([sys.executable, "-c", {child_code!r}], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
record = {{"child": child.pid, "group": os.getpgrp(), "root": os.environ["OPENCODE_CONFIG"]}}
pathlib.Path({str(record_path)!r}).write_text(json.dumps(record))
while not pathlib.Path({str(ready)!r}).exists(): time.sleep(.01)
print(json.dumps(record), flush=True)
sys.stderr.write("normal-stderr Ω\\n")
sys.exit({exit_code})
'''
                    try:
                        result = self.executor(code).run(self.workspace, "prompt", "selected/model", timeout=5, steps=1)
                        record = json.loads(result.stdout)
                        self.assertEqual(result.returncode, exit_code)
                        self.assertEqual(result.stderr, "normal-stderr Ω\n")
                        self.assertFalse(Path(record["root"]).parent.exists())
                        deadline = time.monotonic() + 1
                        while _running(record["child"]) and time.monotonic() < deadline:
                            time.sleep(.02)
                        self.assertFalse(_running(record["child"]), f"Owned child {record['child']} survived exit {exit_code}")
                        self.assertIsNone(unrelated.poll(), "Cleanup killed a process outside the owned group")
                    finally:
                        if record_path.exists():
                            _cleanup_process_fixture(json.loads(record_path.read_text()))
        finally:
            unrelated.terminate()
            unrelated.wait(timeout=3)

    def test_timeout_bounds_detached_pipe_drain_and_preserves_partial_output(self):
        record_path = self.root / "detached-processes.json"
        code = f'''import json,os,pathlib,signal,subprocess,sys,time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(9)"], stdin=subprocess.DEVNULL, start_new_session=True)
record = {{"child": child.pid, "group": os.getpgrp(), "root": os.environ["OPENCODE_CONFIG"]}}
pathlib.Path({str(record_path)!r}).write_text(json.dumps(record))
os.write(1, b"stdout-partial \\xe2\\x82")
os.write(2, "stderr-partial Ω\\r\\n".encode())
time.sleep(30)
'''
        try:
            started = time.monotonic()
            with self.assertRaises(subprocess.TimeoutExpired) as caught:
                self.executor(code).run(self.workspace, "prompt", "selected/model", timeout=1, steps=1)
            elapsed = time.monotonic() - started
            record = json.loads(record_path.read_text())
            self.assertLess(elapsed, 6.5, "Cleanup waited for the detached pipe holder")
            self.assertEqual(caught.exception.timeout, 1)
            self.assertEqual(caught.exception.stdout, "stdout-partial �")
            self.assertEqual(caught.exception.stderr, "stderr-partial Ω\n")
            self.assertFalse(Path(record["root"]).parent.exists())
            self.assertTrue(_running(record["child"]), "Cleanup crossed the owned process-group boundary")
            self.assertFalse(_running(record["group"]), "Executor owner was not reaped")
        finally:
            if record_path.exists():
                _cleanup_process_fixture(json.loads(record_path.read_text()))


def _cleanup_process_fixture(record):
    if _running(record["child"]):
        os.kill(record["child"], signal.SIGKILL)
    try:
        os.killpg(record["group"], signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    deadline = time.monotonic() + 2
    while _running(record["child"]) and time.monotonic() < deadline:
        time.sleep(.02)
    if _running(record["child"]):
        raise AssertionError(f"Fixture child {record['child']} was not cleaned up")


class ExecutorTests(ProcessLifecycleChecks, ProviderReferenceChecks, unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="harness2-executor-test-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()
        self.workspace = self.root / "workspace"
        self.workspace.mkdir()
        self.config_file = self.root / "source.json"
        self.source = {
            "model": "selected/model",
            "provider": {
                "selected": {
                    "npm": "@ai-sdk/openai-compatible",
                    "options": {"apiKey": "credential-never-print", "baseURL": "http://fixture.invalid"},
                    "models": {
                        "model": {"limit": {"context": 991232, "output": 32768}, "variants": {"high": {}}},
                        "other": {"limit": {"context": 1000000, "output": 128000}},
                    },
                },
                "discarded": {"options": {"apiKey": "another-secret"}},
            },
            "mcp": {"unwanted": {"command": ["false"]}},
            "plugin": ["private-unwanted-plugin"],
            "agent": {"build": {"prompt": "private-unwanted-prompt"}},
            "instructions": ["private-unwanted-instruction"],
        }
        self.write_config()

    def write_config(self):
        self.config_file.write_text(json.dumps(self.source), encoding="utf-8")

    def executor(self, code=PROBE):
        return OpenCodeExecutor((sys.executable, "-c", code), self.config_file)

    def harness(self, plugin=None):
        root = self.root / "harness"
        files = {
            "systemprompt.md": "System Ω\n<!-- hidden placeholder -->\n",
            "guardrails.md": "Guardrail sentinel\n",
            "LongTermMEMORY.md": "Memory sentinel\n",
            "tool_descriptions/tool_guidance.md": "Tool guidance sentinel\n",
            "sub_agents/reviewer/AGENT.md": "---\nmode: subagent\ndescription: Review sentinel\n---\nAgent body\n",
            "skills/check/SKILL.md": "---\nname: check\ndescription: Skill sentinel\n---\nSkill body\n",
            "skills/check/scripts/embedded.py": "print('embedded')\n",
            "scripts/helper.py": '"""Helper sentinel."""\nprint("helper")\n',
        }
        if plugin is not None:
            files["plugin/check.ts"] = plugin
        for relative, body in files.items():
            target = root / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(body, encoding="utf-8")
        return root

    def test_process_boundary_preserves_prompt_and_isolates_configuration(self):
        before = self.config_file.read_bytes()
        ambient = {
            **os.environ,
            "PWD": str(self.root),
            "OPENCODE_CONFIG_CONTENT": "private-unwanted-instruction",
            "OPENCODE_CLI_CONFIG_CONTENT": "private-unwanted-instruction",
            "OPENCODE_SIMULATE": "1",
            "OPENCODE_PERMISSION": '{"*":"allow"}',
            "OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX": "1",
            "GOOGLE_CLOUD_PROJECT": "fixture-project",
            "KEEP_UPSTREAM": "preserved",
        }
        prompt = 'Keep "quotes", $(), --flags,\nUnicode Ω and final newline.\n'
        capture = io.StringIO()
        with contextlib.redirect_stdout(capture), contextlib.redirect_stderr(capture):
            result = self.executor().run(
                self.workspace, prompt, "selected/model", timeout=10, steps=9, effort="high", env=ambient
            )
        self.assertIsInstance(result, subprocess.CompletedProcess)
        self.assertEqual(result.returncode, 0, result.stderr)
        payload = json.loads(result.stdout)
        self.assertEqual(payload["prompt"], prompt)
        self.assertEqual(payload["cwd"], str(self.workspace))
        self.assertEqual(payload["env"]["PWD"], str(self.workspace))
        self.assertEqual(payload["argv"], ["run", "--standalone", "--model", "selected/model#high", "--format", "json", "--thinking", "--title", ""])
        self.assertEqual(payload["steps"], 9)
        self.assertEqual(payload["output_limit"], 32768)
        self.assertEqual(payload["models"], ["model", "other"])
        self.assertEqual(payload["mode"], 0o600)
        self.assertEqual(payload["env"]["KEEP_UPSTREAM"], "preserved")
        self.assertEqual(payload["env"]["GOOGLE_CLOUD_PROJECT"], "fixture-project")
        self.assertEqual(payload["env"]["OPENCODE_CONFIG_PROJECT_DISABLE"], "1")
        for name in ("OPENCODE_CONFIG_CONTENT", "OPENCODE_CLI_CONFIG_CONTENT", "OPENCODE_SIMULATE", "OPENCODE_PERMISSION", "OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX"):
            self.assertIsNone(payload["env"][name])
        private = Path(payload["env"]["OPENCODE_CONFIG"]).parent
        for name in ("OPENCODE_DB", "OPENCODE_CONFIG_DIR", "OPENCODE_TEST_HOME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"):
            self.assertTrue(Path(payload["env"][name]).is_relative_to(private))
        self.assertFalse(private.exists())
        self.assertEqual(self.config_file.read_bytes(), before)
        self.assertEqual(list(self.workspace.iterdir()), [])
        self.assertEqual(capture.getvalue(), "")
        self.assertNotIn("credential-never-print", result.stdout + result.stderr)
        self.assertEqual(result.stderr, "fixture-stderr\n")
        self.assertEqual(ambient["OPENCODE_SIMULATE"], "1")

    def test_snapshot_native_and_legacy_models_variants_and_budget(self):
        executor = self.executor()
        self.config_file.write_text("{}", encoding="utf-8")
        legacy = executor._configuration(executor._selection("", ""), self.workspace, 7)
        self.assertEqual(legacy["model"], "selected/model")
        self.assertEqual(legacy["provider"]["selected"]["models"]["other"]["limit"]["output"], 64000)
        self.source["providers"] = {"native": {"package": "@opencode/ai/providers/openai", "models": {"family/model": {"limit": {"output": 100000}}}}}
        self.source["model"] = {"providerID": "native", "model": "family/model", "variant": "high"}
        self.write_config()
        native = self.executor()
        selection = native._selection("", "high")
        config = native._configuration(selection, self.workspace, 4)
        self.assertEqual(selection, "native/family/model#high")
        self.assertNotIn("provider", config)
        self.assertEqual(config["providers"]["native"]["models"]["family/model"]["limit"]["output"], 64000)
        with self.assertRaisesRegex(ValueError, "conflicts"):
            native._selection("native/model#low", "high")
        with self.assertRaisesRegex(ValueError, "absent"):
            native._configuration("missing/model", self.workspace, 1)

    def test_environment_references_are_retained_and_files_rebased(self):
        (self.root / "cert.txt").write_text("fixture-certificate", encoding="utf-8")
        self.source["provider"]["selected"]["options"].update(
            header="{env:HARNESS_FIXTURE_ENV}", certificate="{file:cert.txt}"
        )
        self.write_config()
        executor = self.executor()
        config = executor._configuration("selected/model", self.workspace, 3)
        self.assertEqual(config["provider"]["selected"]["options"]["certificate"], "{file:" + str(self.root / "cert.txt") + "}")
        with self.assertRaisesRegex(ValueError, "HARNESS_FIXTURE_ENV"):
            executor.run(self.workspace, "prompt", "selected/model", timeout=10, steps=3, env={})
        result = executor.run(self.workspace, "prompt", "selected/model", timeout=10, steps=3, env={"HARNESS_FIXTURE_ENV": "fixture-env"})
        self.assertEqual(json.loads(result.stdout)["env"]["HARNESS_FIXTURE_ENV"], "fixture-env")

    def test_materialisation_matches_upstream_and_keeps_deliverables_clean(self):
        from harness2.benchmarks.jobbench import render_opencode_tree

        plugin = 'export default { id: "fixture", async setup() {} };\n'
        harness = self.harness(plugin)
        upstream = self.root / "reference"
        render_opencode_tree(harness, upstream, {})
        config_dir = self.root / "private-config"
        installed = materialise_harness(harness, self.workspace, config_dir)
        self.assertEqual((config_dir / "AGENTS.md").read_bytes(), (upstream / "AGENTS.md").read_bytes())
        for source in (upstream / ".opencode").rglob("*"):
            if source.is_file():
                self.assertEqual((config_dir / source.relative_to(upstream / ".opencode")).read_bytes(), source.read_bytes())
        self.assertEqual(installed, (self.workspace / "scripts/helper.py",))
        self.assertEqual(installed[0].read_bytes(), (harness / "scripts/helper.py").read_bytes())
        self.assertEqual({item.name for item in self.workspace.iterdir()}, {"scripts"})
        result = self.executor().run(self.workspace, "prompt", "selected/model", timeout=10, steps=2, harness_dir=harness)
        payload = json.loads(result.stdout)
        self.assertIn("AGENTS.md", payload["private_files"])
        self.assertIn("skills/check/scripts/embedded.py", payload["private_files"])
        self.assertIn("plugin/check.ts", payload["private_files"])

    def test_legacy_plugins_and_helper_collisions_are_explicit_errors(self):
        harness = self.harness('export const Check = async () => ({ "tool.execute.after": async () => {} });\n')
        with self.assertRaises(UnsupportedHarnessPlugin):
            materialise_harness(harness, self.workspace, self.root / "private-config")
        self.assertEqual(list(self.workspace.iterdir()), [])
        (harness / "plugin/check.ts").unlink()
        existing = self.workspace / "scripts/helper.py"
        existing.parent.mkdir()
        existing.write_text("task-owned", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "conflicts"):
            materialise_harness(harness, self.workspace, self.root / "private-config")
        self.assertEqual(existing.read_text(), "task-owned")

    def test_stdout_stderr_and_nonzero_status_remain_upstream_parseable(self):
        from harness2.core.proposer import _opencode_cost, _opencode_stdout

        stream = '\n'.join(json.dumps(event) for event in (
            {"type": "text", "part": {"type": "text", "text": "answer"}},
            {"type": "step_finish", "part": {"type": "step-finish", "cost": 0.125}},
        )) + '\n'
        code = f"import sys; sys.stdout.write({stream!r}); sys.stderr.write('failure-note'); sys.exit(7)"
        result = self.executor(code).run(self.workspace, "prompt", "selected/model", timeout=10, steps=2)
        self.assertEqual(result.returncode, 7)
        self.assertEqual(result.stdout, stream)
        self.assertEqual(result.stderr, "failure-note")
        self.assertEqual(_opencode_stdout(result.stdout), ("answer", ""))
        self.assertEqual(_opencode_cost(result.stdout), 0.125)

    def test_timeout_cleans_child_group_and_private_roots(self):
        child_code = "import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(60)"
        code = f'''
import json, os, subprocess, sys, time
child = subprocess.Popen([sys.executable, "-c", {child_code!r}], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
print(json.dumps({{"child": child.pid, "root": os.environ["OPENCODE_CONFIG"]}}), flush=True)
time.sleep(60)
'''
        with self.assertRaises(subprocess.TimeoutExpired) as caught:
            self.executor(code).run(self.workspace, "prompt", "selected/model", timeout=1, steps=2)
        payload = json.loads(caught.exception.stdout)
        self.assertFalse(Path(payload["root"]).parent.exists())
        deadline = time.monotonic() + 3
        while _running(payload["child"]) and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertFalse(_running(payload["child"]))


def _running(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    # A dead orphan may await reaping briefly on Linux.
    status = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True)
    return bool(status.stdout.strip()) and not status.stdout.strip().startswith("Z")


@unittest.skipUnless(os.environ.get("HARNESS2_NATIVE_FIXTURE"), "set HARNESS2_NATIVE_FIXTURE to the fork binary")
class NativeExecutorTests(unittest.TestCase):
    setUp = ExecutorTests.setUp
    write_config = ExecutorTests.write_config
    harness = ExecutorTests.harness

    def test_native_isolation_materialisation_and_request_budget(self):
        requests = []
        headers = []
        inside = self.workspace / "input.txt"
        inside.write_text("ALLOWED_INPUT_SENTINEL", encoding="utf-8")
        outside = self.root / "outside.txt"
        outside.write_text("PRIVATE_OUTSIDE_SENTINEL", encoding="utf-8")

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                requests.append(request)
                headers.append((self.headers.get("X-Harness-Fixture"), self.headers.get("Authorization")))
                first = len(requests) == 1
                read = next(tool["function"]["name"] for tool in request["tools"] if tool["function"]["name"].lower() == "read")
                delta = {"role": "assistant", "content": "fixture-ok"}
                if first:
                    delta = {
                        "role": "assistant",
                        "tool_calls": [
                            {"index": index, "id": f"call_{index}", "type": "function", "function": {"name": read, "arguments": json.dumps({"path": str(target)})}}
                            for index, target in enumerate((inside, outside))
                        ],
                    }
                payload = {
                    "id": "chatcmpl_fixture", "object": "chat.completion.chunk", "created": 1,
                    "model": "model", "choices": [{"index": 0, "delta": delta, "finish_reason": None}],
                }
                end = {**payload, "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls" if first else "stop"}], "usage": {"prompt_tokens": 20, "completion_tokens": 4, "total_tokens": 24}}
                body = ("data: " + json.dumps(payload) + "\n\ndata: " + json.dumps(end) + "\n\ndata: [DONE]\n\n").encode()
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 3)
        self.addCleanup(server.shutdown)
        self.source["provider"]["selected"]["options"].update(
            baseURL=f"http://127.0.0.1:{server.server_port}/v1",
            apiKey="{env:ANTHROPIC_API_KEY}",
            headers={"X-Harness-Fixture": "{env:HARNESS2_QUOTED_HEADER}"},
        )
        self.write_config()
        harness = self.harness('export default { id: "fixture", async setup(ctx) { await ctx.session.hook("context", event => { event.options.temperature = 0.123; }); } };\n')
        (self.workspace / "AGENTS.md").write_text("PROJECT_POISON_INSTRUCTION", encoding="utf-8")
        (self.root / "AGENTS.md").write_text("PARENT_POISON_INSTRUCTION", encoding="utf-8")
        (self.workspace / "opencode.json").write_text('{"model":"missing/model","instructions":["bad-file"]}', encoding="utf-8")
        before = self.config_file.read_bytes()
        executor = OpenCodeExecutor((os.environ["HARNESS2_NATIVE_FIXTURE"],), self.config_file)
        quoted_header = 'quoted "header" {env:UNDECLARED} {file:/must-not-read}'
        inherited = {key: os.environ[key] for key in ("PATH", "HOME") if key in os.environ}
        inherited["HARNESS2_QUOTED_HEADER"] = quoted_header
        with patch.dict(os.environ, {"ANTHROPIC_API_KEY": "credential-never-print"}):
            result = executor.run(
                self.workspace, 'Exact "quoted" prompt Ω', "selected/model", timeout=45,
                steps=3, title="native-fixture", harness_dir=harness, env=inherited,
            )
        self.assertEqual(result.returncode, 0, result.stderr[-2000:])
        self.assertIn("fixture-ok", result.stdout)
        self.assertEqual(len(requests), 2)
        self.assertEqual(headers, [(quoted_header, "Bearer credential-never-print")] * 2)
        self.assertNotIn("credential-never-print", result.stdout + result.stderr)
        request = requests[0]
        wire = json.dumps(request, ensure_ascii=False)
        for marker in ("System Ω", "Guardrail sentinel", "Memory sentinel", "Tool guidance sentinel", "Skill sentinel", "Review sentinel"):
            self.assertIn(marker, wire)
        self.assertNotIn("PROJECT_POISON_INSTRUCTION", wire)
        self.assertNotIn("PARENT_POISON_INSTRUCTION", wire)
        self.assertIn('Exact "quoted" prompt Ω', [message.get("content") for message in request["messages"]])
        self.assertEqual(request["max_completion_tokens"], 32768)
        self.assertEqual(request["temperature"], 0.123)
        tool_results = [message for message in requests[1]["messages"] if message["role"] == "tool"]
        self.assertEqual(len(tool_results), 2)
        outputs = {message["tool_call_id"]: message["content"] for message in tool_results}
        self.assertIn("ALLOWED_INPUT_SENTINEL", outputs["call_0"])
        self.assertIn("permission", outputs["call_1"].lower())
        self.assertNotIn("PRIVATE_OUTSIDE_SENTINEL", json.dumps(requests))
        self.assertEqual(self.config_file.read_bytes(), before)
        self.assertEqual({item.name for item in self.workspace.iterdir()}, {"AGENTS.md", "opencode.json", "scripts", "input.txt"})


if __name__ == "__main__":
    unittest.main()
