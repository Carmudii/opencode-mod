"""Run the entire default CLI/core/runtime path against a deterministic local provider."""

import contextlib
import io
import json
import os
from pathlib import Path
import re
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from opencode_harness2.cli import main


@unittest.skipUnless(os.environ.get("HARNESS2_V1_COMMAND"), "requires the pinned source runtime")
class NativeWorkflowTests(unittest.TestCase):
    def test_actual_core_proposer_solver_reflection_and_resume(self):
        requests = []
        failures = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                try:
                    request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    requests.append(request)
                    if len(requests) > 40:
                        raise AssertionError("unexpected provider retry loop")
                    messages = request["messages"]
                    users = json.dumps([item for item in messages if item["role"] == "user"])
                    proposer = "Read MISSION.md first." in users
                    tools_done = any(item["role"] == "tool" for item in messages)
                    tool_call = not proposer and not tools_done
                    delta = {"role": "assistant", "content": "NO_ENTRY" if proposer else "Delivered fixture output."}
                    if tool_call:
                        system = "\n".join(item["content"] for item in messages if item["role"] == "system")
                        directory = re.search(r"Working directory: ([^\n]+)", system).group(1).strip()
                        delta = {"role": "assistant", "tool_calls": [{"index": 0, "id": "write_result", "type": "function", "function": {"name": "write", "arguments": json.dumps({"filePath": str(Path(directory) / "output/answer.md"), "content": "Verified fixture deliverable.\n"})}}]}
                    payload = {"id": "fixture", "object": "chat.completion.chunk", "created": 1, "model": "model", "choices": [{"index": 0, "delta": delta, "finish_reason": None}]}
                    end = {**payload, "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls" if tool_call else "stop"}], "usage": {"prompt_tokens": 20, "completion_tokens": 4, "total_tokens": 24}}
                    body = ("data: " + json.dumps(payload) + "\n\ndata: " + json.dumps(end) + "\n\ndata: [DONE]\n\n").encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                except Exception as error:
                    failures.append(str(error))
                    self.send_error(400)

        with tempfile.TemporaryDirectory(prefix="harness2-native-sweep-") as temporary:
            root = Path(temporary)
            server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                source = root / "source"
                source.mkdir()
                (source / "input.txt").write_text("original")
                config = root / "config.json"
                config.write_text(json.dumps({"model": {"providerID": "fixture", "model": "model"}, "provider": {"fixture": {"npm": "@ai-sdk/openai-compatible", "options": {"apiKey": "fixture-only", "baseURL": f"http://127.0.0.1:{server.server_port}/v1"}, "models": {"model": {"name": "Fixture", "limit": {"context": 200000, "output": 32768}}}}}}))
                settings = root / "settings.json"
                settings.write_text(json.dumps({"command": json.loads(os.environ["HARNESS2_V1_COMMAND"]), "config": str(config)}))
                output = root / "experiment"
                args = ["--settings", str(settings), "run", "--project", str(source), "--output", str(output), "--mode", "sequential", "--k", "1", "--steps", "3", "--timeout", "90", "--effort", "", "Write the requested fixture result to output/answer.md."]
                capture = io.StringIO()
                with contextlib.redirect_stdout(capture), contextlib.redirect_stderr(capture):
                    self.assertEqual(main(args), 0, capture.getvalue())
                    count = len(requests)
                    caller = root / "caller"
                    (caller / "src").mkdir(parents=True)
                    (caller / "src/index.ts").write_text("unrelated project entrypoint")
                    with contextlib.chdir(caller):
                        self.assertEqual(main(args), 0, capture.getvalue())
                self.assertEqual(failures, [])
                self.assertGreaterEqual(count, 7)
                self.assertEqual(len(requests), count)
                report = json.loads((output / "report.json").read_text())
                self.assertEqual(report["domains"][0]["done"], 1)
                self.assertEqual(report["domains"][0]["failed"], 0)
                self.assertTrue(list(output.rglob(".adapt_complete")))
                self.assertEqual((source / "input.txt").read_text(), "original")
                self.assertFalse((source / "output").exists())
            finally:
                server.shutdown()
                thread.join(3)
                server.server_close()


if __name__ == "__main__":
    unittest.main()
