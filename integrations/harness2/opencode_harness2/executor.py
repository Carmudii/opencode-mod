"""Run the V2 fork in a private process and configuration boundary.

The Harness2 algorithms and trajectory parsers remain upstream. This module only
translates their executor boundary; legacy plugin factories require an explicit
V2 port and are rejected before starting OpenCode.
"""

from __future__ import annotations

import copy
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Mapping


OUTPUT_TOKEN_MAX = 64_000


def _read_config(path: Path):
    """Read JSON/JSONC without expanding references or exposing source in errors."""
    try:
        text = path.read_text(encoding="utf-8")
        content = list(text)
        decoder = json.JSONDecoder()
        index = 0
        previous = None
        before_comma = ""
        while index < len(text):
            char = text[index]
            if char == '"':
                # Let the JSON decoder validate escapes and skip whole strings.
                _, index = decoder.raw_decode(text, index)
                previous = index - 1
                continue
            if text.startswith("//", index):
                end = index + 2
                while end < len(text) and text[end] not in "\r\n":
                    end += 1
            elif text.startswith("/*", index):
                end = text.find("*/", index + 2)
                if end == -1:
                    raise ValueError("Unterminated comment")
                end += 2
            else:
                if char in "}]" and previous is not None and text[previous] == ",":
                    # Do not turn empty/missing values such as [,] into valid JSON.
                    if before_comma not in ("", "{", "[", ":", ","):
                        content[previous] = " "
                if char not in " \t\r\n":
                    if char == ",":
                        before_comma = text[previous] if previous is not None else ""
                    previous = index
                index += 1
                continue
            # Whitespace keeps comments from joining separate tokens (e.g. 1/**/2).
            content[index:end] = [token if token in "\r\n" else " " for token in text[index:end]]
            index = end
        return json.loads("".join(content))
    except (ValueError, UnicodeError):
        raise ValueError("Configuration must be valid UTF-8 JSON or JSONC") from None


class UnsupportedHarnessPlugin(ValueError):
    """An upstream plugin cannot be loaded by the V2 plugin API."""


def materialise_harness(
    harness_dir: Path,
    workspace: Path,
    config_dir: Path,
    *,
    context: Mapping[str, str] | None = None,
) -> tuple[Path, ...]:
    """Render all eight components using the pinned workspace_agents_md renderer.

    Always-on text, agents, complete skill directories and native plugins go in
    config_dir. Only helpers go in workspace/scripts, matching upstream guidance.
    Return those helper paths so callers can exclude them from deliverables.
    """
    from harness2.benchmarks.jobbench import render_opencode_tree

    harness_dir = Path(harness_dir).resolve(strict=True)
    workspace = Path(workspace).resolve(strict=True)
    config_dir = Path(config_dir)
    if not harness_dir.is_dir() or not workspace.is_dir():
        raise ValueError("Harness and workspace must be directories")
    for plugin in sorted((harness_dir / "plugin").glob("*.ts")):
        if plugin.name.startswith("_"):
            continue
        body = plugin.read_text(encoding="utf-8")
        if (
            "@opencode-ai/plugin" in body
            or not re.search(r"\bexport\s+default\b", body)
            or re.search(r"\bexport\s+default\s+(?:async\s+)?(?:function\b|\()", body)
            or not re.search(r"\b(?:setup|effect)\b", body)
        ):
            raise UnsupportedHarnessPlugin(
                f"{plugin.name}: legacy OpenCode plugin factories are not supported by V2; "
                "provide a default definition with id and setup/effect via an explicit V2 port"
            )

    config_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.TemporaryDirectory(prefix="render-", dir=config_dir.parent) as temporary:
        rendered = Path(temporary) / "harness"
        render_opencode_tree(harness_dir, rendered, dict(context or {}))
        scripts = sorted((rendered / "scripts").glob("*"))
        # Check every destination before copying, including symlinks, so a helper
        # collision cannot overwrite a task file or escape the job workspace.
        destinations = tuple(workspace / "scripts" / item.name for item in scripts)
        if scripts and (workspace / "scripts").is_symlink():
            raise ValueError("Harness scripts directory must not be a symlink")
        for source, target in zip(scripts, destinations):
            if target.is_symlink() or (
                target.exists() and (not target.is_file() or target.read_bytes() != source.read_bytes())
            ):
                raise ValueError(f"Harness helper conflicts with workspace file: scripts/{source.name}")
        shutil.copytree(rendered / ".opencode", config_dir, dirs_exist_ok=True)
        instructions = rendered / "AGENTS.md"
        if instructions.is_file():
            shutil.copyfile(instructions, config_dir / "AGENTS.md")
        for source, target in zip(scripts, destinations):
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, target)
    return destinations


class OpenCodeExecutor:
    def __init__(self, command: tuple[str, ...], config_file: Path):
        if not command or any(not isinstance(item, str) or not item for item in command):
            raise ValueError("OpenCode command must contain nonempty strings")
        self.command = tuple(command)
        self.config_file = Path(config_file).resolve(strict=True)
        config = _read_config(self.config_file)
        if not isinstance(config, dict):
            raise ValueError("Provider configuration must be a JSON object")
        # Intentionally retain no global instructions, agents, MCP or plugin settings.
        self._snapshot = {
            key: copy.deepcopy(config[key]) for key in ("model", "provider", "providers") if key in config
        }

    def run(
        self,
        workspace: Path,
        prompt: str,
        model: str,
        *,
        timeout: int,
        steps: int,
        title: str = "",
        effort: str = "",
        harness_dir: Path | None = None,
        env: Mapping[str, str] | None = None,
    ) -> subprocess.CompletedProcess[str]:
        """Run one job; timeout raises TimeoutExpired after owned children exit.

        A native executable or a Bun + absolute source-entrypoint prefix is accepted.
        env retains the proposer's upstream environment policy; isolation controls
        replace inherited OpenCode controls. This is process/config isolation, not
        an OS sandbox for shell commands or plugins.
        """
        workspace = Path(workspace).resolve(strict=True)
        if not workspace.is_dir():
            raise ValueError("Workspace must be a directory")
        if not isinstance(prompt, str) or not prompt.strip():
            raise ValueError("Prompt must be nonempty text")
        if isinstance(timeout, bool) or not isinstance(timeout, int) or timeout <= 0:
            raise ValueError("timeout must be a positive integer")
        if isinstance(steps, bool) or not isinstance(steps, int) or steps <= 0:
            raise ValueError("steps must be a positive integer")
        selection = self._selection(model, effort)
        config = self._configuration(selection, workspace, steps)
        config, inherited, variables = _prepare_configuration(config, env)

        with tempfile.TemporaryDirectory(prefix="opencode-harness2-") as temporary:
            root = Path(temporary).resolve()
            config_dir = root / "config"
            for directory in ("config", "home", "data", "state", "cache", "xdg-config", "tmp"):
                (root / directory).mkdir(mode=0o700)
            if harness_dir is not None:
                materialise_harness(harness_dir, workspace, config_dir)
                config["permissions"].extend(
                    {"action": "external_directory", "resource": resource, "effect": "allow"}
                    for resource in (str(config_dir), f"{config_dir}/**")
                )
            private_config = root / "opencode.json"
            with private_config.open("x", encoding="utf-8") as output:
                os.chmod(private_config, 0o600)
                output.write(_configuration_json(config))
                output.write("\n")
            child_env = {
                key: value
                for key, value in inherited.items()
                if not key.startswith("OPENCODE_") or key in variables
            }
            child_env.update(
                {
                    "PWD": str(workspace),
                    "XDG_CONFIG_HOME": str(root / "xdg-config"),
                    "XDG_DATA_HOME": str(root / "data"),
                    "XDG_STATE_HOME": str(root / "state"),
                    "XDG_CACHE_HOME": str(root / "cache"),
                    "TMPDIR": str(root / "tmp"),
                    "OPENCODE_TEST_HOME": str(root / "home"),
                    "OPENCODE_CONFIG_DIR": str(config_dir),
                    "OPENCODE_CONFIG": str(private_config),
                    "OPENCODE_CONFIG_PROJECT_DISABLE": "1",
                    "OPENCODE_DB": str(root / "opencode.db"),
                    "OPENCODE_DISABLE_MODELS_FETCH": "1",
                }
            )
            argv = [
                *self.command,
                "run",
                "--standalone",
                "--model",
                selection,
                "--format",
                "json",
                "--thinking",
                "--title",
                title,
            ]
            process = subprocess.Popen(
                argv,
                cwd=workspace,
                env=child_env,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                start_new_session=True,
            )
            try:
                stdout, stderr = process.communicate(prompt, timeout=timeout)
            except subprocess.TimeoutExpired:
                stdout, stderr = _stop_group(process)
                raise subprocess.TimeoutExpired(argv, timeout, output=stdout, stderr=stderr) from None
            except BaseException:
                _stop_group(process)
                raise
            else:
                _stop_group(process)
            return subprocess.CompletedProcess(argv, process.returncode, stdout, stderr)

    def _selection(self, model: str, effort: str) -> str:
        selected = model or self._snapshot.get("model")
        if isinstance(selected, dict):
            selected = (
                f"{selected.get('providerID', '')}/{selected.get('model', '')}"
                + (f"#{selected['variant']}" if selected.get("variant") else "")
            )
        if not isinstance(selected, str) or not re.fullmatch(r"[^/#]+/[^#]+(?:#[^#]+)?", selected):
            raise ValueError("Select a configured model as provider/model#variant")
        if effort:
            if "#" in effort:
                raise ValueError("effort must be a variant name")
            base, separator, variant = selected.partition("#")
            if separator and variant != effort:
                raise ValueError("Model variant conflicts with effort")
            selected = f"{base}#{effort}"
        return selected

    def _configuration(self, selection: str, workspace: Path, steps: int) -> dict:
        provider_id = selection.split("/", 1)[0]
        result: dict = {"model": selection}
        for key in ("provider", "providers"):
            definitions = self._snapshot.get(key, {})
            if not isinstance(definitions, dict) or provider_id not in definitions:
                continue
            provider = copy.deepcopy(definitions[provider_id])
            if not isinstance(provider, dict):
                raise ValueError("Selected provider definition must be an object")
            models = provider.setdefault("models", {})
            if not isinstance(models, dict):
                raise ValueError("Selected provider models must be an object")
            # A catalog-only model's real limit is unknown at this boundary. Do not
            # replace that catalog value with an invented limit.
            for definition in models.values():
                if not isinstance(definition, dict):
                    raise ValueError("Configured model definition must be an object")
                limit = definition.get("limit")
                if isinstance(limit, dict) and isinstance(limit.get("output"), int) and limit["output"] > 0:
                    limit["output"] = min(limit["output"], OUTPUT_TOKEN_MAX)
            result[key] = {provider_id: _absolute_file_references(provider, self.config_file.parent)}
        if not any(key in result for key in ("provider", "providers")):
            raise ValueError(f"Provider {provider_id!r} is absent from the provider-only snapshot")
        result["agents"] = {"build": {"steps": steps}}
        result["permissions"] = [
            {"action": "external_directory", "resource": "*", "effect": "deny"},
            {"action": "external_directory", "resource": str(workspace), "effect": "allow"},
            {"action": "external_directory", "resource": f"{workspace}/**", "effect": "allow"},
        ]
        result["update"] = "disable"
        result["share"] = "disabled"
        return result


def _absolute_file_references(value, directory: Path):
    if isinstance(value, dict):
        return {key: _absolute_file_references(item, directory) for key, item in value.items()}
    if isinstance(value, list):
        return [_absolute_file_references(item, directory) for item in value]
    if not isinstance(value, str):
        return value

    def absolute(match: re.Match[str]) -> str:
        target = Path(match[1]).expanduser()
        if not target.is_absolute():
            target = directory / target
        return "{file:" + str(target.resolve()) + "}"

    return re.sub(r"\{file:([^}]+)\}", absolute, value)


def _variables(value) -> set[str]:
    if isinstance(value, dict):
        return set().union(*(_variables(item) for item in value.values()))
    if isinstance(value, list):
        return set().union(*(_variables(item) for item in value))
    if isinstance(value, str):
        return set(re.findall(r"\{env:([^}]+)\}", value))
    return set()


def _prepare_configuration(config: dict, env: Mapping[str, str] | None):
    """Resolve selected providers once, restoring only their declared environment.

    Upstream Proposer.env deliberately drops some credentials. Explicit caller
    values still win, including empty values. Provider env arrays are restored
    without assuming their SDK-specific authentication meaning.
    """
    inherited = dict(os.environ if env is None else env)
    providers = {key: config[key] for key in ("provider", "providers") if key in config}
    required = _variables(providers)
    variables = set(required)
    for definitions in providers.values():
        for provider in definitions.values():
            names = provider.get("env", [])
            if not isinstance(names, list) or any(not isinstance(name, str) or not name for name in names):
                raise ValueError("Provider env must be an array of nonempty variable names")
            variables.update(names)
    for name in variables:
        if name not in inherited and name in os.environ:
            inherited[name] = os.environ[name]
    for name in required:
        if not inherited.get(name):
            raise ValueError(f"Provider configuration requires environment variable {name}")

    def resolve(value):
        if isinstance(value, dict):
            return {key: resolve(item) for key, item in value.items()}
        if isinstance(value, list):
            return [resolve(item) for item in value]
        if not isinstance(value, str):
            return value

        def substitute(match: re.Match[str]) -> str:
            if match[1] == "env":
                return inherited[match[2]]
            try:
                return Path(match[2]).read_text(encoding="utf-8").strip()
            except (OSError, UnicodeError):
                raise ValueError("Provider file reference must be readable UTF-8 text") from None

        return re.sub(r"\{(env|file):([^}]+)\}", substitute, value)

    return {**config, **resolve(providers)}, inherited, variables


def _configuration_json(config: dict) -> str:
    # OpenCode substitutes raw JSON before parsing. Escape only placeholder
    # openers so referenced contents stay literal after its single JSON decode.
    return json.dumps(config, ensure_ascii=False).replace("{env:", r"\u007benv:").replace(
        "{file:", r"\u007bfile:"
    )


def _signal_group(process: subprocess.Popen[str], signum: int) -> None:
    for attempt in range(5):
        try:
            os.killpg(process.pid, signum)
            return
        except ProcessLookupError:
            return
        except PermissionError:
            # Darwin can report EPERM while an exiting group's last members are
            # zombies. Allow that short transition, but retain a real denial.
            if sys.platform != "darwin" or attempt == 4:
                raise
            # The owner may have exited after the initial poll. Reap it without
            # waiting so its zombie cannot keep every bounded retry at EPERM.
            process.poll()
            time.sleep(0.01)


def _stop_group(process: subprocess.Popen[str]) -> tuple[str, str]:
    """Stop only the group created with start_new_session, with bounded pipe drains."""
    # Reap an already exited owner before signalling: its zombie can otherwise
    # keep Darwin's group lookup returning EPERM until this parent collects it.
    process.poll()
    _signal_group(process, signal.SIGTERM)
    try:
        output = process.communicate(timeout=3)
    except subprocess.TimeoutExpired:
        _signal_group(process, signal.SIGKILL)
        try:
            return process.communicate(timeout=1)
        except subprocess.TimeoutExpired as error:
            # A detached descendant can retain the pipes after the owned group is
            # dead. Keep captured bytes, close our readers, and reap only our child.
            output = tuple(
                (value or b"").decode(process.encoding or "utf-8", errors="replace")
                .replace("\r\n", "\n").replace("\r", "\n")
                for value in (error.output, error.stderr)
            )
            for stream in (process.stdin, process.stdout, process.stderr):
                if stream is not None:
                    stream.close()
            try:
                process.wait(timeout=1)
            except subprocess.TimeoutExpired as failure:
                failure.output, failure.stderr = output
                raise
            return output
    # A descendant can close the captured pipes and ignore SIGTERM even after
    # the owner exits. Finish the owned group before removing its private roots.
    _signal_group(process, signal.SIGKILL)
    return output
