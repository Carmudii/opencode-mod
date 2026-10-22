from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from opencode_harness2.upstream_executor import UpstreamExecutor, materialise_upstream_harness
from test_executor import ProcessLifecycleChecks, ProviderReferenceChecks


V1_PLUGIN = '''import { tool, type Plugin } from "@opencode-ai/plugin"
export const HarnessFixture: Plugin = async ({ directory, client, $ }) => {
  if (typeof $ !== "function") throw new Error("V1 plugin input missing");
  return {
    tool: {
      parity_probe: tool({
        description: "Custom V1 fixture tool",
        args: { text: tool.schema.string() },
        async execute(args, context) {
          const config = await client.config.get();
          if (!config.data) throw new Error("V1 client config missing");
          return "CUSTOM_SENTINEL:" + args.text + ":" + (context.directory === directory);
        },
      }),
    },
    "tool.execute.after": async (input, output) => {
      if (input.tool === "parity_probe") output.output += "|AFTER_SENTINEL:" + input.args.text;
    },
    "experimental.chat.system.transform": async (_input, output) => {
      output.system.push("SYSTEM_HOOK_SENTINEL");
    },
  };
};
'''

PROBE = r'''
import json, os, pathlib, stat, sys
source = pathlib.Path(os.environ["OPENCODE_CONFIG"])
config = json.loads(source.read_text())
private = pathlib.Path(os.environ["OPENCODE_CONFIG_DIR"])
assert config["provider"]["selected"]["options"]["apiKey"] == "credential-never-print"
assert set(config["provider"]) == {"selected"}
assert not any(key in config for key in ("mcp", "plugin", "instructions", "agents"))
print(json.dumps({
  "argv": sys.argv[1:], "stdin": sys.stdin.read(), "cwd": os.getcwd(),
  "env": {key: value for key, value in os.environ.items() if key.startswith(("OPENCODE_", "XDG_")) or key in ("PWD", "HOME", "GOOGLE_CLOUD_PROJECT", "KEEP_UPSTREAM")},
  "mode": stat.S_IMODE(source.stat().st_mode), "model": config["model"],
  "steps": config["agent"]["build"]["steps"], "enabled": config["enabled_providers"],
  "models": sorted(config["provider"]["selected"]["models"]),
  "output": config["provider"]["selected"]["models"]["other"]["limit"]["output"],
  "sdk": str((private / "node_modules/@opencode-ai/plugin").resolve()),
  "locked": json.loads((private / "package-lock.json").read_text())["packages"][""]["dependencies"],
  "plugin": (private / "plugin/fixture.ts").read_text() if (private / "plugin/fixture.ts").exists() else None,
}))
print("fixture-stderr", file=sys.stderr)
'''


class UpstreamExecutorTests(ProcessLifecycleChecks, ProviderReferenceChecks, unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="harness2-v1-test-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.workspace = self.root / "workspace"
        self.workspace.mkdir()
        self.package = self.root / "runtime/packages/opencode"
        self.package.mkdir(parents=True)
        self.sdk = self.package.parent / "plugin"
        self.sdk.mkdir()
        (self.sdk / "package.json").write_text(json.dumps({"name": "@opencode-ai/plugin", "version": "1.14.18"}))
        self.config_file = self.root / "source.json"
        self.source = {
            "model": "selected/model",
            "provider": {
                "selected": {
                    "npm": "@ai-sdk/openai-compatible",
                    "options": {"apiKey": "credential-never-print", "baseURL": "http://fixture.invalid/v1"},
                    "models": {
                        "model": {"limit": {"context": 1000000, "output": 32768}, "variants": {"high": {}}},
                        "other": {"limit": {"context": 1000000, "output": 128000}},
                    },
                },
                "discarded": {"options": {"apiKey": "another-secret"}},
            },
            "mcp": {"unwanted": {"command": ["false"]}},
            "plugin": ["unwanted-plugin"],
            "agent": {"build": {"prompt": "unwanted-prompt"}},
            "instructions": ["unwanted-instruction"],
        }
        self.write_config()

    def write_config(self):
        self.config_file.write_text(json.dumps(self.source), encoding="utf-8")

    def executor(self, code=PROBE):
        return UpstreamExecutor((sys.executable, "-c", code, "--cwd", str(self.package)), self.config_file)

    def harness(self):
        harness = self.root / "harness"
        files = {
            "systemprompt.md": "SYSTEM_COMPONENT Ω\n<!-- renderer removes this -->\n",
            "guardrails.md": "GUARDRAIL_COMPONENT. When checking, load the `check` skill.\n",
            "LongTermMEMORY.md": "MEMORY_COMPONENT\n",
            "tool_descriptions/tool_guidance.md": "TOOL_GUIDANCE_COMPONENT\n",
            "sub_agents/reviewer/AGENT.md": "---\nmode: subagent\ndescription: REVIEWER_COMPONENT\n---\nReviewer body\n",
            "skills/check/SKILL.md": "---\nname: check\ndescription: SKILL_DESCRIPTION_COMPONENT\n---\nSKILL_BODY_COMPONENT\n",
            "skills/check/scripts/embedded.py": "print('embedded')\n",
            "scripts/helper.py": '"""HELPER_DESCRIPTION_COMPONENT."""\nprint("HELPER_EXECUTED_COMPONENT")\n',
            "plugin/fixture.ts": V1_PLUGIN,
        }
        for relative, body in files.items():
            target = harness / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(body, encoding="utf-8")
        return harness

    def test_process_uses_exact_v1_flags_and_private_provider_snapshot(self):
        before = self.config_file.read_bytes()
        inherited = {
            **os.environ, "PWD": str(self.root), "OPENCODE_CONFIG_CONTENT": "poison",
            "OPENCODE_PURE": "1", "OPENCODE_SERVER_PASSWORD": "unwanted-password",
            "OPENCODE_CONFIG_PROJECT_DISABLE": "1", "OPENCODE_DB": "unwanted-db",
            "GOOGLE_CLOUD_PROJECT": "fixture-project", "KEEP_UPSTREAM": "preserved",
        }
        prompt = 'Keep "quotes", $(), --flags,\nUnicode Ω.\n'
        result = self.executor().run(self.workspace, prompt, "", timeout=10, steps=11, effort="high", env=inherited)
        self.assertEqual(result.returncode, 0, result.stderr)
        record = json.loads(result.stdout)
        self.assertEqual(record["argv"], ["--cwd", str(self.package), "run", prompt, "--dir", str(self.workspace), "--model", "selected/model", "--title", "", "--format", "json", "--thinking", "--variant", "high"])
        self.assertEqual(record["stdin"], "")
        self.assertEqual(record["cwd"], str(self.workspace))
        self.assertEqual(record["env"]["PWD"], str(self.workspace))
        self.assertEqual(record["steps"], 11)
        self.assertEqual(record["enabled"], ["selected"])
        self.assertEqual(record["models"], ["model", "other"])
        self.assertEqual(record["output"], 128000)  # V1 applies the environment cap itself.
        self.assertEqual(record["mode"], 0o600)
        self.assertEqual(record["sdk"], str(self.sdk))
        self.assertIn("@opencode-ai/plugin", record["locked"])
        for key in ("OPENCODE_CONFIG_CONTENT", "OPENCODE_PURE", "OPENCODE_SERVER_PASSWORD", "OPENCODE_CONFIG_PROJECT_DISABLE"):
            self.assertNotIn(key, record["env"])
        self.assertEqual(record["env"]["GOOGLE_CLOUD_PROJECT"], "fixture-project")
        self.assertEqual(record["env"]["KEEP_UPSTREAM"], "preserved")
        self.assertEqual(record["env"]["OPENCODE_DISABLE_PROJECT_CONFIG"], "1")
        self.assertEqual(record["env"]["OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX"], "64000")
        permissions = json.loads(record["env"]["OPENCODE_PERMISSION"])["external_directory"]
        self.assertEqual(permissions["*"], "deny")
        self.assertEqual(permissions[str(self.workspace)], "allow")
        private = Path(record["env"]["OPENCODE_CONFIG"]).parent
        for key in ("OPENCODE_DB", "OPENCODE_CONFIG_DIR", "OPENCODE_TEST_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"):
            self.assertTrue(Path(record["env"][key]).is_relative_to(private))
        self.assertFalse(private.exists())
        self.assertEqual(self.config_file.read_bytes(), before)
        self.assertEqual(list(self.workspace.iterdir()), [])
        self.assertNotIn("credential-never-print", result.stdout + result.stderr)
        self.assertEqual(result.stderr, "fixture-stderr\n")

    def test_all_eight_components_match_upstream_without_plugin_translation(self):
        from harness2.benchmarks.jobbench import render_opencode_tree
        from harness2.core import tree
        from harness2.substrate.opencode import OPENCODE_SURFACE

        harness = self.harness()
        self.assertEqual(tree.validate(OPENCODE_SURFACE, tree.read_tree(OPENCODE_SURFACE, harness))["plugins"], 1)
        reference = self.root / "reference"
        render_opencode_tree(harness, reference, {})
        private = self.root / "private"
        installed = materialise_upstream_harness(harness, self.workspace, private)
        self.assertEqual((private / "AGENTS.md").read_bytes(), (reference / "AGENTS.md").read_bytes())
        for source in (reference / ".opencode").rglob("*"):
            if source.is_file():
                self.assertEqual((private / source.relative_to(reference / ".opencode")).read_bytes(), source.read_bytes())
        self.assertEqual(installed, (self.workspace / "scripts/helper.py",))
        self.assertEqual(installed[0].read_bytes(), (harness / "scripts/helper.py").read_bytes())
        result = self.executor().run(self.workspace, "prompt", "selected/model", timeout=10, steps=3, harness_dir=harness)
        self.assertEqual(json.loads(result.stdout)["plugin"], V1_PLUGIN)
        self.assertEqual({p.name for p in self.workspace.iterdir()}, {"scripts"})

    def test_helper_collision_preserves_task_owned_file(self):
        harness = self.harness()
        target = self.workspace / "scripts/helper.py"
        target.parent.mkdir()
        target.write_text("task-owned")
        with self.assertRaisesRegex(ValueError, "conflicts"):
            materialise_upstream_harness(harness, self.workspace, self.root / "private")
        self.assertEqual(target.read_text(), "task-owned")

    def test_snapshot_references_model_selection_and_native_config_rejection(self):
        self.source["provider"]["selected"]["options"].update(header="{env:NEEDED}", file="{file:cert.txt}")
        self.write_config()
        executor = self.executor()
        self.config_file.write_text("{}")
        config = executor._configuration("selected/model", self.workspace, 4)
        self.assertEqual(config["provider"]["selected"]["options"]["file"], "{file:" + str(self.root / "cert.txt") + "}")
        with self.assertRaisesRegex(ValueError, "NEEDED"):
            executor.run(self.workspace, "prompt", "selected/model", timeout=10, steps=4, env={})
        self.assertEqual(executor._selection("selected/model#high", "high"), "selected/model#high")
        with self.assertRaisesRegex(ValueError, "conflicts"):
            executor._selection("selected/model#high", "low")
        with self.assertRaisesRegex(ValueError, "legacy 'provider'"):
            executor._configuration("missing/model", self.workspace, 4)

    def test_output_and_nonzero_code_remain_upstream_parseable(self):
        from harness2.core.proposer import _opencode_cost, _opencode_stdout

        stream = '\n'.join(json.dumps(event) for event in (
            {"type": "text", "part": {"type": "text", "text": "answer"}},
            {"type": "step_finish", "part": {"type": "step-finish", "cost": 0.125}},
        )) + '\n'
        code = f"import sys; sys.stdout.write({stream!r}); sys.stderr.write('failure-note'); sys.exit(7)"
        result = self.executor(code).run(self.workspace, "prompt", "selected/model", timeout=10, steps=2)
        self.assertEqual((result.returncode, result.stdout, result.stderr), (7, stream, "failure-note"))
        self.assertEqual(_opencode_stdout(result.stdout), ("answer", ""))
        self.assertEqual(_opencode_cost(result.stdout), 0.125)

    def test_interleaved_normalization_preserves_v1_values_and_rejects_unsupported_fields(self):
        model = self.source["provider"]["selected"]["models"]["model"]
        for value in (True, False, {"field": "reasoning_content"}, {"field": "reasoning_details"}, {"field": "reasoning"}):
            with self.subTest(interleaved=value):
                model["interleaved"] = value
                self.write_config()
                before = self.config_file.read_bytes()
                config = self.executor()._configuration("selected/model", self.workspace, 3)
                actual = config["provider"]["selected"]["models"]["model"]
                if value is False:
                    self.assertNotIn("interleaved", actual)
                else:
                    expected = {"field": "reasoning_content"} if value == {"field": "reasoning"} else value
                    self.assertEqual(actual["interleaved"], expected)
                self.assertEqual(self.config_file.read_bytes(), before)
                self.assertEqual(model["interleaved"], value)
        for value in (None, "unsupported-secret", {"field": "unsupported-secret"}):
            with self.subTest(interleaved=value):
                model["interleaved"] = value
                self.write_config()
                with self.assertRaisesRegex(ValueError, "interleaved") as caught:
                    self.executor()._configuration("selected/model", self.workspace, 3)
                self.assertNotIn("unsupported-secret", str(caught.exception))
        model["interleaved"] = {"field": "reasoning"}
        model["provider"] = {"npm": "@ai-sdk/anthropic"}
        self.write_config()
        with self.assertRaisesRegex(ValueError, "openai-compatible"):
            self.executor()._configuration("selected/model", self.workspace, 3)

    def test_compatible_env_alternatives_respect_explicit_keys_and_sdk_boundaries(self):
        provider = self.source["provider"]["selected"]
        provider["env"] = ["HARNESS2_FIRST_KEY", "HARNESS2_SECOND_KEY"]
        code = '''import json,os,pathlib
config=json.loads(pathlib.Path(os.environ["OPENCODE_CONFIG"]).read_text())
print(json.dumps(config["provider"]["selected"]["options"].get("apiKey")))
'''
        for first, explicit, expected in (("first", None, "first"), ("", None, "second"), ("first", "explicit", "explicit"), ("first", "", "")):
            with self.subTest(first=first, explicit=explicit):
                provider["options"].pop("apiKey", None)
                if explicit is not None:
                    provider["options"]["apiKey"] = explicit
                self.write_config()
                before = self.config_file.read_bytes()
                with patch.dict(os.environ, {"HARNESS2_FIRST_KEY": "ambient-first"}):
                    result = self.executor(code).run(self.workspace, "prompt", "selected/model", timeout=5, steps=1,
                                                    env={"HARNESS2_FIRST_KEY": first, "HARNESS2_SECOND_KEY": "second"})
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(result.stdout), expected)
                self.assertEqual(self.config_file.read_bytes(), before)
        provider["options"].pop("apiKey")
        self.write_config()
        with self.assertRaisesRegex(ValueError, "options.apiKey"):
            self.executor(code).run(self.workspace, "prompt", "selected/model", timeout=5, steps=1,
                                    env={"HARNESS2_FIRST_KEY": "", "HARNESS2_SECOND_KEY": ""})
        for sdk, override in (("@ai-sdk/amazon-bedrock", None), ("@ai-sdk/openai-compatible", "@ai-sdk/anthropic")):
            with self.subTest(sdk=sdk, override=override):
                provider["npm"] = sdk
                provider["models"]["model"]["provider"] = {"npm": override} if override else {}
                self.write_config()
                result = self.executor(code).run(self.workspace, "prompt", "selected/model", timeout=5, steps=1,
                                                env={"HARNESS2_FIRST_KEY": "region", "HARNESS2_SECOND_KEY": "profile"})
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIsNone(json.loads(result.stdout))

    def test_timeout_cleans_process_group_and_private_storage(self):
        stubborn = "import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(60)"
        code = f'''import json,os,subprocess,sys,time
child = subprocess.Popen([sys.executable, "-c", {stubborn!r}], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
print(json.dumps({{"child": child.pid, "root": os.environ["OPENCODE_CONFIG"]}}), flush=True)
time.sleep(60)
'''
        with self.assertRaises(subprocess.TimeoutExpired) as caught:
            self.executor(code).run(self.workspace, "prompt", "selected/model", timeout=1, steps=2)
        record = json.loads(caught.exception.stdout)
        self.assertFalse(Path(record["root"]).parent.exists())
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            status = subprocess.run(["ps", "-o", "stat=", "-p", str(record["child"])], capture_output=True, text=True).stdout.strip()
            if not status or status.startswith("Z"):
                break
            time.sleep(0.02)
        self.assertTrue(not status or status.startswith("Z"))


@unittest.skipUnless(os.environ.get("HARNESS2_V1_COMMAND"), "set HARNESS2_V1_COMMAND to a JSON source-command tuple")
class PinnedRuntimeTests(unittest.TestCase):
    setUp = UpstreamExecutorTests.setUp
    write_config = UpstreamExecutorTests.write_config
    harness = UpstreamExecutorTests.harness

    def test_compatible_env_alternatives_and_explicit_empty_key_reach_native_headers(self):
        headers = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                headers.append(self.headers.get("Authorization"))
                if len(headers) > 4:
                    self.send_error(400, "Unexpected extra fixture request")
                    return
                payload = {"id": "chatcmpl_auth", "object": "chat.completion.chunk", "created": 1, "model": "model",
                           "choices": [{"index": 0, "delta": {"role": "assistant", "content": "auth-fixture-ok"}, "finish_reason": None}]}
                end = {**payload, "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]}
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
        provider = self.source["provider"]["selected"]
        provider["env"] = ["HARNESS2_FIRST_KEY", "HARNESS2_SECOND_KEY"]
        provider["options"]["baseURL"] = f"http://127.0.0.1:{server.server_port}/v1"
        expected_headers = []
        for first, explicit, expected in (("first", None, "Bearer first"), ("", None, "Bearer second"), ("first", "explicit", "Bearer explicit"), ("first", "", None)):
            with self.subTest(first=first, explicit=explicit):
                provider["options"].pop("apiKey", None)
                if explicit is not None:
                    provider["options"]["apiKey"] = explicit
                self.write_config()
                before = self.config_file.read_bytes()
                executor = UpstreamExecutor(tuple(json.loads(os.environ["HARNESS2_V1_COMMAND"])), self.config_file)
                inherited = {key: os.environ[key] for key in ("PATH", "HOME") if key in os.environ}
                inherited.update({"HARNESS2_FIRST_KEY": first, "HARNESS2_SECOND_KEY": "second"})
                result = executor.run(self.workspace, "Reply briefly.", "selected/model", timeout=45, steps=1,
                                      title="auth-fixture", env=inherited)
                expected_headers.append(expected)
                self.assertEqual(result.returncode, 0, result.stderr[-2000:])
                self.assertIn("auth-fixture-ok", result.stdout)
                self.assertEqual(len(headers), len(expected_headers))
                self.assertEqual(headers[-1], expected)
                self.assertEqual(self.config_file.read_bytes(), before)

    def test_v2_reasoning_alias_in_all_models_preserves_native_reasoning_and_usage(self):
        requests = []
        inside = self.workspace / "input.txt"
        inside.write_text("FIXTURE_INPUT")

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                requests.append(request)
                if len(requests) > 2:
                    self.send_error(400, "Unexpected extra fixture request")
                    return
                first = len(requests) == 1
                delta = {"role": "assistant", "content": "fixture-ok"}
                if first:
                    delta = {"role": "assistant", "reasoning": "REASONING_SENTINEL", "tool_calls": [{
                        "index": 0, "id": "read_fixture", "type": "function",
                        "function": {"name": "read", "arguments": json.dumps({"filePath": str(inside)})},
                    }]}
                payload = {"id": "chatcmpl_fixture", "object": "chat.completion.chunk", "created": 1,
                           "model": "model", "choices": [{"index": 0, "delta": delta, "finish_reason": None}]}
                end = {**payload, "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls" if first else "stop"}],
                       "usage": {"prompt_tokens": 100, "completion_tokens": 10, "total_tokens": 110,
                                 "prompt_tokens_details": {"cached_tokens": 30},
                                 "completion_tokens_details": {"reasoning_tokens": 6}}}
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
        provider = self.source["provider"]["selected"]
        provider["options"]["baseURL"] = f"http://127.0.0.1:{server.server_port}/v1"
        for model in provider["models"].values():
            model.update({"interleaved": {"field": "reasoning"}, "reasoning": True, "temperature": True,
                          "tool_call": True, "modalities": {"input": ["text", "image"], "output": ["text"]},
                          "cost": {"input": 0, "output": 0, "cache_read": 0, "cache_write": 0},
                          "limit": {"context": 991232, "output": 32768}})
        self.write_config()
        before = self.config_file.read_bytes()
        executor = UpstreamExecutor(tuple(json.loads(os.environ["HARNESS2_V1_COMMAND"])), self.config_file)
        inherited = {key: os.environ[key] for key in ("PATH", "HOME") if key in os.environ}
        result = executor.run(self.workspace, "Read input.txt and answer.", "selected/model", timeout=90, steps=3, env=inherited)
        self.assertEqual(result.returncode, 0, result.stderr[-3000:])
        self.assertIn("fixture-ok", result.stdout)
        self.assertEqual(len(requests), 2)
        assistant = next(message for message in requests[1]["messages"] if message["role"] == "assistant")
        self.assertEqual(assistant["reasoning_content"], "REASONING_SENTINEL")
        self.assertNotIn("reasoning", assistant)
        events = [json.loads(line) for line in result.stdout.splitlines() if line.strip().startswith("{")]
        finishes = [event["part"]["tokens"] for event in events if event.get("type") == "step_finish"]
        self.assertEqual(len(finishes), 2)
        for tokens in finishes:
            self.assertEqual(tokens, {"total": 110, "input": 70, "output": 4, "reasoning": 6, "cache": {"read": 30, "write": 0}})
        self.assertEqual(self.config_file.read_bytes(), before)
        self.assertNotIn("credential-never-print", result.stdout + result.stderr)

    def test_pinned_v1_factories_skills_permissions_and_budget_across_two_requests(self):
        requests = []
        failures = []
        headers = []
        inside = self.workspace / "input.txt"
        inside.write_text("ALLOWED_INPUT_SENTINEL")
        outside = self.root / "outside.txt"
        outside.write_text("PRIVATE_OUTSIDE_SENTINEL")

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                try:
                    request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    requests.append(request)
                    headers.append((self.headers.get("X-Harness-Fixture"), self.headers.get("Authorization")))
                    if len(requests) > 2:
                        raise AssertionError("Unexpected extra provider request")
                    first = len(requests) == 1
                    delta = {"role": "assistant", "content": "fixture-ok"}
                    if first:
                        tools = {tool["function"]["name"] for tool in request["tools"]}
                        calls = [
                            ("parity_probe", {"text": "fixture"}),
                            ("skill", {"name": "check"}),
                            ("read", {"filePath": str(inside)}),
                            ("read", {"filePath": str(outside)}),
                            ("bash", {"command": f"{sys.executable} scripts/helper.py", "description": "Run harness helper"}),
                        ]
                        if not all(name in tools for name, _ in calls):
                            raise AssertionError(f"Missing fixture tools: {sorted(tools)}")
                        delta = {"role": "assistant", "tool_calls": [
                            {"index": i, "id": f"call_{i}", "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}
                            for i, (name, args) in enumerate(calls)
                        ]}
                    payload = {"id": "chatcmpl_fixture", "object": "chat.completion.chunk", "created": 1, "model": "model", "choices": [{"index": 0, "delta": delta, "finish_reason": None}]}
                    end = {**payload, "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls" if first else "stop"}], "usage": {"prompt_tokens": 20, "completion_tokens": 4, "total_tokens": 24}}
                    body = ("data: " + json.dumps(payload) + "\n\ndata: " + json.dumps(end) + "\n\ndata: [DONE]\n\n").encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                except Exception as error:
                    failures.append(str(error))
                    self.send_error(400)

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
        harness = self.harness()
        (self.workspace / "AGENTS.md").write_text("PROJECT_POISON_INSTRUCTION")
        (self.root / "AGENTS.md").write_text("PARENT_POISON_INSTRUCTION")
        (self.workspace / "opencode.json").write_text('{"model":"missing/model","instructions":["bad-file"]}')
        before = self.config_file.read_bytes()
        command = tuple(json.loads(os.environ["HARNESS2_V1_COMMAND"]))
        executor = UpstreamExecutor(command, self.config_file)
        quoted_header = 'quoted "header" {env:UNDECLARED} {file:/must-not-read}'
        inherited = {key: os.environ[key] for key in ("PATH", "HOME") if key in os.environ}
        inherited.update({
            "HARNESS2_QUOTED_HEADER": quoted_header,
            "npm_config_registry": f"http://127.0.0.1:{server.server_port}/registry",
        })
        with patch.dict(os.environ, {"ANTHROPIC_API_KEY": "credential-never-print"}):
            result = executor.run(
                self.workspace, 'Exact "quoted" prompt Ω', "selected/model", timeout=90,
                steps=3, title="strict-fixture", harness_dir=harness, env=inherited,
            )
        self.assertEqual(failures, [], result.stderr[-3000:])
        self.assertEqual(result.returncode, 0, result.stderr[-3000:])
        self.assertIn("fixture-ok", result.stdout)
        self.assertEqual(len(requests), 2)
        self.assertEqual(headers, [(quoted_header, "Bearer credential-never-print")] * 2)
        self.assertNotIn("credential-never-print", result.stdout + result.stderr)
        for request in requests:
            self.assertEqual(request["max_tokens"], 32768)
            self.assertIn("SYSTEM_HOOK_SENTINEL", json.dumps(request))
        wire = json.dumps(requests[0], ensure_ascii=False)
        for marker in ("SYSTEM_COMPONENT Ω", "GUARDRAIL_COMPONENT", "MEMORY_COMPONENT", "TOOL_GUIDANCE_COMPONENT", "SKILL_DESCRIPTION_COMPONENT", "REVIEWER_COMPONENT", "HELPER_DESCRIPTION_COMPONENT"):
            self.assertIn(marker, wire)
        self.assertNotIn("PROJECT_POISON_INSTRUCTION", wire)
        self.assertNotIn("PARENT_POISON_INSTRUCTION", wire)
        outputs = {message["tool_call_id"]: message["content"] for message in requests[1]["messages"] if message["role"] == "tool"}
        self.assertEqual(len(outputs), 5)
        self.assertIn("CUSTOM_SENTINEL:fixture:true|AFTER_SENTINEL:fixture", outputs["call_0"])
        self.assertIn("SKILL_BODY_COMPONENT", outputs["call_1"])
        self.assertIn("embedded.py", outputs["call_1"])
        self.assertIn("ALLOWED_INPUT_SENTINEL", outputs["call_2"])
        self.assertIn("permission", outputs["call_3"].lower())
        self.assertIn("HELPER_EXECUTED_COMPONENT", outputs["call_4"])
        self.assertNotIn("PRIVATE_OUTSIDE_SENTINEL", json.dumps(requests))
        self.assertEqual(self.config_file.read_bytes(), before)
        self.assertEqual((harness / "plugin/fixture.ts").read_text(), V1_PLUGIN)
        self.assertEqual({item.name for item in self.workspace.iterdir()}, {"AGENTS.md", "opencode.json", "scripts", "input.txt"})


if __name__ == "__main__":
    unittest.main()
