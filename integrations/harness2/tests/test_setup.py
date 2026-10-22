import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


class SetupTests(unittest.TestCase):
    def test_jsonc_preflight_without_installed_packages_preserves_inputs(self):
        script = Path(__file__).resolve().parents[3] / "script/setup-harness2.py"
        for provider_jsonc, settings_jsonc in ((True, False), (False, True), (True, True)):
            with self.subTest(provider_jsonc=provider_jsonc, settings_jsonc=settings_jsonc), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                config_dir = root / "config"
                config_dir.mkdir()
                config = config_dir / "opencode.json"
                settings = config_dir / "harness2.json"
                provider = json.dumps({"provider": {"fixture": {"options": {
                    "baseURL": "https://fixture.invalid/a//b/*c*/",
                    "apiKey": "{env:HARNESS2_UNSET}", "certificate": "{file:missing}",
                }}}})
                config.write_text("// Provider\n" + provider[:-1] + ",}\n" if provider_jsonc else provider)
                settings.write_text('/* Settings */\n{"existing": "preserve",}\n' if settings_jsonc else '{"existing": "preserve"}')
                binary = root / "opencode"
                binary.write_text("#!/bin/sh\nprintf 'fixture-version\\n'\n")
                binary.chmod(0o755)
                before = {path: path.read_bytes() for path in (config, settings, binary)}
                # A real preflight reaches this deliberately unsupported version,
                # then stops before creating roots or installing dependencies.
                result = subprocess.run([
                    sys.executable, "-I", "-S", "-B", str(script), "--uv", "unused",
                    "--opencode", str(binary), "--root", str(root / "runtime"),
                    "--config-dir", str(config_dir), "--bin-dir", str(root / "bin"),
                ], capture_output=True, text=True, timeout=10)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("must be a native OpenCode V2 executable", result.stderr)
                self.assertEqual(result.stdout, "")
                self.assertEqual({path: path.read_bytes() for path in before}, before)
                self.assertFalse((root / "runtime").exists())
                self.assertFalse((root / "bin").exists())
                self.assertFalse((config_dir / "commands").exists())

    def test_provider_configuration_cannot_alias_managed_outputs(self):
        spec = importlib.util.spec_from_file_location("harness2_setup", Path(__file__).resolve().parents[3] / "script/setup-harness2.py")
        setup = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(setup)
        for destination_name in ("settings", "launcher", "command"):
            for alias in ("same_path", "symlink", "hardlink"):
                with self.subTest(destination=destination_name, alias=alias), tempfile.TemporaryDirectory() as temporary:
                    root = Path(temporary)
                    config_dir = root / "config"
                    (config_dir / "commands").mkdir(parents=True)
                    bin_dir = root / "bin"
                    bin_dir.mkdir()
                    destinations = {
                        "settings": config_dir / "harness2.json",
                        "launcher": bin_dir / "opencode-harness2",
                        "command": config_dir / "commands/harness.md",
                    }
                    body = json.dumps({"provider": {}, "note": "# Managed by opencode-mod/script/setup-harness2.py; Managed by opencode-mod Harness2"})
                    for path in destinations.values():
                        path.write_text(body)
                    destination = destinations[destination_name]
                    config = destination if alias == "same_path" else root / "provider.json"
                    if alias == "symlink":
                        config.symlink_to(destination)
                    if alias == "hardlink":
                        config.hardlink_to(destination)
                    before = {path: path.read_bytes() for path in (*destinations.values(), config)}
                    args = ["setup-harness2.py", "--uv", "unused", "--opencode", "/unused/opencode", "--root", str(root / "runtime"), "--config-dir", str(config_dir), "--bin-dir", str(bin_dir), "--config", str(config)]
                    with patch("sys.argv", args), patch.object(setup.subprocess, "run", side_effect=AssertionError("installation started before preflight")):
                        with self.assertRaisesRegex(RuntimeError, "overlap"):
                            setup.main()
                    self.assertEqual({path: path.read_bytes() for path in before}, before)
                    self.assertFalse((root / "runtime").exists())

    def test_managed_outputs_cannot_overlap_each_other(self):
        spec = importlib.util.spec_from_file_location("harness2_setup", Path(__file__).resolve().parents[3] / "script/setup-harness2.py")
        setup = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(setup)
        for alias in ("hardlink", "nested"):
            with self.subTest(alias=alias), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                config_dir = root / "config"
                config_dir.mkdir()
                config = config_dir / "opencode.json"
                config.write_text("{}")
                settings = config_dir / "harness2.json"
                settings.write_text(json.dumps({"note": "# Managed by opencode-mod/script/setup-harness2.py"}))
                bin_dir = settings if alias == "nested" else root / "bin"
                paths = [config, settings]
                if alias == "hardlink":
                    bin_dir.mkdir()
                    launcher = bin_dir / "opencode-harness2"
                    launcher.hardlink_to(settings)
                    paths.append(launcher)
                before = {path: path.read_bytes() for path in paths}
                args = ["setup-harness2.py", "--uv", "unused", "--opencode", "/unused/opencode", "--root", str(root / "runtime"), "--config-dir", str(config_dir), "--bin-dir", str(bin_dir)]
                with patch("sys.argv", args), patch.object(setup.subprocess, "run", side_effect=AssertionError("installation started before preflight")):
                    with self.assertRaisesRegex(RuntimeError, "overlap"):
                        setup.main()
                self.assertEqual({path: path.read_bytes() for path in before}, before)
                self.assertFalse((root / "runtime").exists())

    def test_distinct_files_with_matching_contents_pass_preflight(self):
        spec = importlib.util.spec_from_file_location("harness2_setup", Path(__file__).resolve().parents[3] / "script/setup-harness2.py")
        setup = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(setup)
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            config_dir = root / "config"
            config_dir.mkdir()
            for filename in ("opencode.json", "harness2.json"):
                (config_dir / filename).write_text("{}")
            args = ["setup-harness2.py", "--uv", "unused", "--opencode", "/unused/opencode", "--root", str(root / "runtime"), "--config-dir", str(config_dir), "--bin-dir", str(root / "bin")]
            with patch("sys.argv", args), patch.object(setup.subprocess, "run", side_effect=RuntimeError("version probe reached")) as run:
                with self.assertRaisesRegex(RuntimeError, "version probe reached"):
                    setup.main()
            run.assert_called_once()
            self.assertFalse((root / "runtime").exists())

    def test_conflicts_and_invalid_config_leave_all_destinations_unchanged(self):
        spec = importlib.util.spec_from_file_location("harness2_setup", Path(__file__).resolve().parents[3] / "script/setup-harness2.py")
        setup = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(setup)
        for reason in ("launcher", "command", "invalid_config", "invalid_jsonc", "invalid_settings"):
            with self.subTest(reason=reason), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                config_dir = root / "config"
                (config_dir / "commands").mkdir(parents=True)
                bin_dir = root / "bin"
                bin_dir.mkdir()
                settings = config_dir / "harness2.json"
                settings.write_text('{"existing": "SYNTHETIC-DO-NOT-ECHO", /* unclosed' if reason == "invalid_settings" else json.dumps({"existing": "preserve"}))
                config = config_dir / "opencode.json"
                config.write_text({"invalid_config": "invalid JSON", "invalid_jsonc": '{"note": "SYNTHETIC-DO-NOT-ECHO", /* unclosed'}.get(reason, "{}"))
                launcher = bin_dir / "opencode-harness2"
                launcher.write_text("user-owned" if reason == "launcher" else "# Managed by opencode-mod/script/setup-harness2.py")
                command = config_dir / "commands/harness.md"
                command.write_text("user-owned" if reason == "command" else "<!-- Managed by opencode-mod Harness2 -->")
                before = {path: path.read_bytes() for path in (settings, config, launcher, command)}
                args = ["setup-harness2.py", "--uv", "unused", "--opencode", "/unused/opencode", "--root", str(root / "runtime"), "--config-dir", str(config_dir), "--bin-dir", str(bin_dir)]
                with patch("sys.argv", args), patch.object(setup.subprocess, "run", side_effect=AssertionError("installation started before preflight")):
                    with self.assertRaises((RuntimeError, ValueError)) as caught:
                        setup.main()
                    self.assertNotIn("SYNTHETIC-DO-NOT-ECHO", str(caught.exception))
                self.assertEqual({path: path.read_bytes() for path in before}, before)
                self.assertFalse((root / "runtime").exists())


if __name__ == "__main__":
    unittest.main()
