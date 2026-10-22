#!/usr/bin/env python3
"""Install the optional Harness2 runner without changing the main OpenCode service."""

import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--uv", default=shutil.which("uv"), help="uv executable (manages a private Python 3.12 environment)")
    parser.add_argument("--opencode", type=Path, required=True, help="native compiled OpenCode V2 executable")
    parser.add_argument("--root", type=Path, default=Path.home() / ".cache/opencode/harness2")
    parser.add_argument("--bin-dir", type=Path, default=Path.home() / ".local/bin")
    parser.add_argument("--config-dir", type=Path, default=Path.home() / ".config/opencode")
    parser.add_argument("--config", type=Path, help="provider JSON or JSONC; defaults to CONFIG_DIR/opencode.json")
    args = parser.parse_args()
    if not args.uv:
        parser.error("Install uv from https://docs.astral.sh/uv/getting-started/installation/ or supply --uv.")
    repo = Path(__file__).resolve().parent.parent
    package = repo / "integrations/harness2"
    # Bootstrap the stdlib-only loader from this checkout before installing dependencies.
    spec = importlib.util.spec_from_file_location("harness2_executor", package / "opencode_harness2/executor.py")
    executor = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(executor)
    config_dir = args.config_dir.expanduser().resolve()
    config = (args.config or config_dir / "opencode.json").expanduser().resolve()
    config_data = executor._read_config(config)
    if not isinstance(config_data, dict) or any(not isinstance(config_data.get(key, {}), dict) for key in ("provider", "providers")):
        raise ValueError("Provider configuration must be a JSON object with provider maps.")
    settings_path = config_dir / "harness2.json"
    launcher = args.bin_dir.expanduser().resolve() / "opencode-harness2"
    command_path = config_dir / "commands/harness.md"
    destinations = (settings_path, launcher, command_path)
    for index, destination in enumerate(destinations):
        for previous in (config, *destinations[:index]):
            resolved, other = destination.resolve(), previous.resolve()
            if (
                resolved == other or resolved in other.parents or other in resolved.parents
                or (destination.exists() and previous.exists() and destination.samefile(previous))
            ):
                raise RuntimeError("Installation destinations must not overlap the provider configuration or one another: " + str(destination))
    marker = "# Managed by opencode-mod/script/setup-harness2.py"
    for destination, owner in ((launcher, marker), (command_path, "Managed by opencode-mod Harness2")):
        if destination.is_symlink() or (destination.exists() and owner not in destination.read_text()):
            raise RuntimeError("An unrelated installation already exists at " + str(destination) + "; preserve it or select another destination.")
    if settings_path.is_symlink():
        raise RuntimeError("Use a regular file for the Harness2 settings destination.")
    settings = executor._read_config(settings_path) if settings_path.exists() else {}
    if not isinstance(settings, dict):
        raise ValueError("Harness2 settings must be a JSON object.")
    manifest = json.loads((package / "opencode_harness2/upstream.json").read_text())
    pin = manifest["commit"]
    binary = args.opencode.expanduser().resolve()
    version = subprocess.run([str(binary), "--version"], text=True, capture_output=True, check=True).stdout.strip().removeprefix("opencode v")
    if not version.startswith("2."):
        raise RuntimeError("--opencode must be a native OpenCode V2 executable.")
    root = args.root.expanduser().resolve()
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    upstream = root / "upstream"
    if not upstream.exists():
        subprocess.run(["gh", "repo", "clone", "google-research/harness2", str(upstream)], check=True)
        subprocess.run(["git", "checkout", "--detach", pin], cwd=upstream, check=True)
    revision = subprocess.run(["git", "rev-parse", "HEAD"], cwd=upstream, text=True, capture_output=True, check=True).stdout.strip()
    if revision != pin:
        raise RuntimeError("Existing Harness2 checkout has a different revision. Preserve it and choose a new --root.")
    environment = dict(os.environ)
    environment.update({"UV_CACHE_DIR": str(root / "toolchain/uv-cache"), "UV_PYTHON_INSTALL_DIR": str(root / "toolchain/python")})
    venv = root / "venv"
    if not (venv / "bin/python").exists():
        subprocess.run([args.uv, "venv", "--python", "3.12", str(venv)], env=environment, check=True)
    python = venv / "bin/python"
    subprocess.run([args.uv, "pip", "install", "--python", str(python), "-e", str(upstream)], env=environment, check=True)
    subprocess.run([args.uv, "pip", "install", "--python", str(python), "--no-deps", "-e", str(package)], env=environment, check=True)
    subprocess.run([str(python), "-c", "from opencode_harness2.provenance import verify_upstream; print(verify_upstream())"], check=True)
    runtime = root / "runtime"
    runtime.mkdir(parents=True, exist_ok=True)
    source = runtime / "opencode"
    runtime_pin = manifest["runtime"]["commit"]
    if not source.exists():
        subprocess.run(["gh", "repo", "clone", "anomalyco/opencode", str(source), "--", "--filter=blob:none", "--no-checkout"], check=True)
        subprocess.run(["git", "checkout", "--detach", runtime_pin], cwd=source, check=True)
    revision = subprocess.run(["git", "rev-parse", "HEAD"], cwd=source, text=True, capture_output=True, check=True).stdout.strip()
    if revision != runtime_pin:
        raise RuntimeError("Existing experimental OpenCode checkout has a different revision. Choose a new --root.")
    compatibility = upstream / "third_party/patches/opencode-compat.diff"
    if hashlib.sha256(compatibility.read_bytes()).hexdigest() != manifest["runtime"]["compat_patch_sha256"]:
        raise RuntimeError("Harness2's official compatibility patch does not match the pinned manifest.")
    applied = subprocess.run(["git", "apply", "--reverse", "--check", str(compatibility)], cwd=source, capture_output=True).returncode == 0
    if not applied:
        dirty = subprocess.run(["git", "diff", "HEAD", "--name-only"], cwd=source, text=True, capture_output=True, check=True).stdout.strip()
        if dirty:
            raise RuntimeError("Experimental OpenCode has unexpected changes; preserve it and choose a new --root.")
        subprocess.run(["git", "apply", str(compatibility)], cwd=source, check=True)
    tools = runtime / "tools"
    bun = tools / "node_modules/.bin/bun"
    if not bun.exists():
        subprocess.run(["npm", "install", "--prefix", str(tools), "--no-audit", "--no-fund", "bun@" + manifest["runtime"]["bun"]], check=True)
    command = [str(bun), "run", "--cwd", str(source / "packages/opencode"), "--conditions=browser", "src/index.ts"]
    subprocess.run([str(python), "-c", "import sys; from opencode_harness2.provenance import verify_runtime; print(verify_runtime(tuple(sys.argv[1:])))", *command], check=True)
    runtime_env = dict(environment)
    runtime_env["PATH"] = str(bun.parent) + os.pathsep + runtime_env.get("PATH", "")
    runtime_env["HUSKY"] = "0"
    subprocess.run([str(bun), "install", "--frozen-lockfile"], cwd=source, env=runtime_env, check=True)
    settings.update({"command": command, "native_command": [str(binary)], "config": str(config)})
    with tempfile.TemporaryDirectory(prefix="setup-check-", dir=root) as temporary:
        staged = Path(temporary) / "settings.json"
        staged.write_text(json.dumps(settings))
        subprocess.run([str(python), "-m", "opencode_harness2", "--settings", str(staged), "doctor"], check=True)
    config_dir.mkdir(parents=True, exist_ok=True)
    settings_path.write_text(json.dumps(settings, indent=2) + "\n")
    launcher.parent.mkdir(parents=True, exist_ok=True)
    launcher.write_text("#!/bin/sh\n" + marker + "\nexec " + shlex.quote(str(python)) + " -m opencode_harness2 --settings " + shlex.quote(str(settings_path)) + ' "$@"\n')
    launcher.chmod(0o755)
    command_text = (package / "command.md").read_text().replace("@LAUNCHER@", str(launcher))
    command_path.parent.mkdir(parents=True, exist_ok=True)
    command_path.write_text(command_text)
    print("Installed " + str(launcher) + " and /harness. Main service and provider configuration were not changed.")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as exc:
        print("error: " + str(exc), file=sys.stderr)
        raise SystemExit(1)
