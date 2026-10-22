import contextlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from opencode_harness2.cli import _configuration_hash, _parser, _runtime, main
from opencode_harness2.executor import OpenCodeExecutor, _configuration_json, _prepare_configuration
from opencode_harness2.upstream_executor import UpstreamExecutor


class JsoncTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="harness2-jsonc-test-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.config = self.root / "opencode.json"
        self.settings = self.root / "settings.json"
        self.args = _parser().parse_args([
            "--settings", str(self.settings), "--runtime", "v2", "--opencode", sys.executable,
            "--config", str(self.config), "doctor",
        ])

    def readers(self):
        return {
            "cli": lambda: _runtime(self.args)[2],
            "v2": lambda: OpenCodeExecutor((sys.executable,), self.config)._snapshot,
            "upstream": lambda: UpstreamExecutor((sys.executable,), self.config)._snapshot,
        }

    def test_json_and_jsonc_preserve_strings_and_nested_values(self):
        literal = 'https://fixture.invalid/a//b/*c*/?q=,} ",] \\ Ω {env:LITERAL} {file:literal}'
        source = '''{
  // Comments may contain "quotes", commas, } ], and {file:missing}
  "model": "fixture/model", /* block comment\n with "quotes" */
  "provider": {
    "fixture": {
      "env": ["FIRST", /* between entries */ "SECOND",],
      "options": {"literal": %s,},
      "models": {"model": {},},
    },
  }, /* before closing */
} // comment at EOF''' % json.dumps(literal, ensure_ascii=False)
        expected = {
            "model": "fixture/model",
            "provider": {"fixture": {
                "env": ["FIRST", "SECOND"], "options": {"literal": literal}, "models": {"model": {}},
            }},
        }
        for text in (json.dumps(expected), source, source.replace("\n", "\r\n"), source.replace("\n", "\r")):
            self.config.write_bytes(text.encode("utf-8"))
            before = self.config.read_bytes()
            for name, read in self.readers().items():
                with self.subTest(reader=name, newlines=repr(text[-25:])):
                    self.assertEqual(read(), expected)
                    self.assertEqual(self.config.read_bytes(), before)

    def test_malformed_jsonc_is_rejected_without_echoing_values(self):
        sensitive = "SYNTHETIC-DO-NOT-ECHO"
        invalid = (
            '/* unterminated', '{,}', '[,]', '[1,,]', '{"x":,}',
            '{"x": 1/* separator */2}', '{"x": tr/* separator */ue}',
            "{'x': 1}", '{unquoted: 1}', '"bad\\q"', '"unterminated',
            '[1,}', '{"x": 1,]', '{} {}',
        )
        for tail in invalid:
            self.config.write_text('{"model": "' + sensitive + '", "provider": ' + tail + '}')
            for name, read in self.readers().items():
                with self.subTest(reader=name, tail=tail):
                    with self.assertRaises(ValueError) as caught:
                        read()
                    self.assertNotIn(sensitive, str(caught.exception))
        self.config.write_bytes(b'{"model":"' + sensitive.encode() + b'"}\xff')
        for name, read in self.readers().items():
            with self.subTest(reader=name, encoding="invalid"):
                with self.assertRaises(ValueError) as caught:
                    read()
                self.assertNotIn(sensitive, str(caught.exception))

    def test_doctor_and_both_dry_run_runtimes_accept_jsonc_without_inference(self):
        self.config.write_text('''{
          // Source keeps the original JSON filename.
          "model": "fixture/model",
          "provider": {"fixture": {"options": {"apiKey": "SYNTHETIC-DO-NOT-ECHO",},},},
        }''')
        command = [sys.executable, "-c", 'import sys; assert sys.argv[1:] == ["--version"]; print("2.1.2")']
        self.settings.write_text("// Runtime paths\n" + json.dumps({
            "config": str(self.config), "native_command": command, "command": command,
        })[:-1] + ",}")
        before = (self.config.read_bytes(), self.settings.read_bytes())
        source = self.root / "source"
        source.mkdir()
        output = self.root / "output"
        calls = [
            ["--runtime", "v2", "doctor"],
            *(["--runtime", runtime, "run", "--project", str(source), "--output", str(output), "--dry-run", "Describe source"] for runtime in ("v2", "upstream")),
        ]
        for args in calls:
            stdout, stderr = io.StringIO(), io.StringIO()
            with self.subTest(args=args), contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                self.assertEqual(main(["--settings", str(self.settings), *args]), 0, stderr.getvalue())
                result = json.loads(stdout.getvalue())
                if args[-1] == "doctor":
                    self.assertEqual(result["opencode"], "2.1.2")
                    self.assertFalse(result["inference_performed"])
                else:
                    self.assertEqual(result["models"], {role: "fixture/model" for role in ("solver", "improver", "selector")})
                self.assertNotIn("SYNTHETIC-DO-NOT-ECHO", stdout.getvalue() + stderr.getvalue())
                self.assertFalse(output.exists())
                self.assertEqual((self.config.read_bytes(), self.settings.read_bytes()), before)

    def test_references_and_resume_hashes_keep_their_existing_boundary(self):
        source = {
            "model": "fixture/model",
            "provider": {"fixture": {
                "npm": "@ai-sdk/openai-compatible", "env": ["HARNESS2_JSONC_AUTH"],
                "options": {"apiKey": "{env:HARNESS2_JSONC_KEY}", "certificate": "{file:cert.txt}"},
            }},
        }
        self.config.write_text("/* ignored {file:missing} {env:UNDECLARED} */\n" + json.dumps(source)[:-1] + ",}")
        certificate = 'certificate "quoted"\n// literal /* text */ {env:UNDECLARED}'
        (self.root / "cert.txt").write_text(certificate)
        key = 'key "quoted"\n// literal /* text */ {file:/must-not-read}'
        with patch.dict(os.environ, {"HARNESS2_JSONC_KEY": key, "HARNESS2_JSONC_AUTH": "auth-one"}):
            loaded = _runtime(self.args)[2]
            original = _configuration_hash(loaded, self.config)
            self.assertEqual(original, _configuration_hash(source, self.config))
            for executor_type in (OpenCodeExecutor, UpstreamExecutor):
                executor = executor_type((sys.executable,), self.config)
                prepared, inherited, variables = _prepare_configuration(executor._configuration("fixture/model", self.root, 3), {})
                options = prepared["provider"]["fixture"]["options"]
                self.assertEqual(options["apiKey"], key)
                self.assertEqual(options["certificate"], certificate)
                self.assertEqual(inherited["HARNESS2_JSONC_AUTH"], "auth-one")
                self.assertEqual(variables, {"HARNESS2_JSONC_KEY", "HARNESS2_JSONC_AUTH"})
                serialized = _configuration_json(prepared)
                self.assertNotIn("{env:", serialized)
                self.assertNotIn("{file:", serialized)
                self.assertEqual(json.loads(serialized), prepared)
            for name in ("HARNESS2_JSONC_KEY", "HARNESS2_JSONC_AUTH"):
                with patch.dict(os.environ, {name: "changed"}):
                    self.assertNotEqual(original, _configuration_hash(loaded, self.config))
            (self.root / "cert.txt").write_text("changed")
            self.assertNotEqual(original, _configuration_hash(loaded, self.config))


if __name__ == "__main__":
    unittest.main()
