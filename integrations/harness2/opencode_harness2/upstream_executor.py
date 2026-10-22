"""Isolated transport for Harness2's pinned OpenCode 1.14.18 source runtime.

The local cell uses upstream's workspace_agents_md renderer. Its rendered text,
agents, skills and V1 plugins live in a private config root; only scripts retain
their upstream workspace-relative paths. No plugin API translation is performed.
The bootstrap owner verifies the checkout, official patch and Bun version.
"""

from __future__ import annotations

import copy
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Mapping

from .executor import (
    OpenCodeExecutor, _absolute_file_references, _configuration_json,
    _prepare_configuration, _stop_group,
)


INSTALL_MODE = "workspace_agents_md"
OUTPUT_TOKEN_MAX = 64_000


def materialise_upstream_harness(
    harness_dir: Path,
    workspace: Path,
    config_dir: Path,
    *,
    context: Mapping[str, str] | None = None,
) -> tuple[Path, ...]:
    """Copy the upstream renderer's output unchanged, including V1 plugin factories.

    Return installed workspace helper paths for deliverable exclusion. Existing
    differing helpers are errors; project instructions/configuration are untouched.
    """
    from harness2.benchmarks.jobbench import render_opencode_tree

    harness_dir = Path(harness_dir).resolve(strict=True)
    workspace = Path(workspace).resolve(strict=True)
    config_dir = Path(config_dir)
    if not harness_dir.is_dir() or not workspace.is_dir():
        raise ValueError("Harness and workspace must be directories")
    config_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.TemporaryDirectory(prefix="render-", dir=config_dir.parent) as temporary:
        rendered = Path(temporary) / "harness"
        render_opencode_tree(harness_dir, rendered, dict(context or {}))
        scripts = sorted((rendered / "scripts").glob("*"))
        destinations = tuple(workspace / "scripts" / source.name for source in scripts)
        if scripts and (workspace / "scripts").is_symlink():
            raise ValueError("Harness scripts directory must not be a symlink")
        for source, target in zip(scripts, destinations):
            if target.is_symlink() or (
                target.exists() and (not target.is_file() or target.read_bytes() != source.read_bytes())
            ):
                raise ValueError(f"Harness helper conflicts with workspace file: scripts/{source.name}")
        shutil.copytree(rendered / ".opencode", config_dir, dirs_exist_ok=True)
        if (rendered / "AGENTS.md").is_file():
            shutil.copyfile(rendered / "AGENTS.md", config_dir / "AGENTS.md")
        for source, target in zip(scripts, destinations):
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, target)
    return destinations


class UpstreamExecutor(OpenCodeExecutor):
    """Use the shared read-only provider snapshot with the actual V1 execution API."""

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
        """Return original JSONL/stderr; timeouts kill the owned process group.

        command is the pinned Bun source prefix, including --cwd packages/opencode.
        V1 receives the prompt as a positional argument, as upstream supplies it;
        its own CLI quoting behavior is deliberately preserved. This isolates
        configuration and storage, not arbitrary shell/plugin filesystem access.
        """
        workspace = Path(workspace).resolve(strict=True)
        if not workspace.is_dir():
            raise ValueError("Workspace must be a directory")
        if not isinstance(prompt, str) or not prompt.strip():
            raise ValueError("Prompt must be nonempty text")
        for name, value in (("timeout", timeout), ("steps", steps)):
            if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
                raise ValueError(f"{name} must be a positive integer")
        selection, _, variant = self._selection(model, effort).partition("#")
        config = self._configuration(selection, workspace, steps)
        config, inherited, variables = _prepare_configuration(config, env)
        _resolve_compatible_api_key(config, inherited)
        sdk = _plugin_package(self.command)

        with tempfile.TemporaryDirectory(prefix="harness2-upstream-") as temporary:
            root = Path(temporary).resolve()
            for name in ("home", "data", "state", "cache", "config", "tmp", "npm-cache"):
                (root / name).mkdir(mode=0o700)
            # One discovery root avoids duplicate plugin/agent loading. The provider
            # snapshot is outside it, so global + explicit config cannot load it twice.
            config_dir = root / "config" / "opencode"
            config_dir.mkdir(mode=0o700)
            _seed_plugin_sdk(config_dir, sdk)
            if harness_dir is not None:
                materialise_upstream_harness(harness_dir, workspace, config_dir)
            allow = {"*": "deny"}
            for allowed in (workspace, config_dir):
                allow[str(allowed)] = "allow"
                allow[f"{allowed}/**"] = "allow"
            permission = {"external_directory": allow}
            private_config = root / "opencode.json"
            with private_config.open("x", encoding="utf-8") as output:
                os.chmod(private_config, 0o600)
                output.write(_configuration_json(config))
                output.write("\n")
            child_env = {
                key: value for key, value in inherited.items()
                if not key.startswith("OPENCODE_") or key in variables
            }
            child_env.update({
                "PWD": str(workspace),
                "XDG_CONFIG_HOME": str(root / "config"),
                "XDG_DATA_HOME": str(root / "data"),
                "XDG_STATE_HOME": str(root / "state"),
                "XDG_CACHE_HOME": str(root / "cache"),
                "TMPDIR": str(root / "tmp"),
                "npm_config_cache": str(root / "npm-cache"),
                "BUN_INSTALL_CACHE_DIR": str(root / "cache" / "bun"),
                "BUN_RUNTIME_TRANSPILER_CACHE_PATH": str(root / "cache" / "transpiler"),
                "OPENCODE_TEST_HOME": str(root / "home"),
                "OPENCODE_CONFIG_DIR": str(config_dir),
                "OPENCODE_CONFIG": str(private_config),
                "OPENCODE_DISABLE_PROJECT_CONFIG": "1",
                "OPENCODE_DISABLE_CLAUDE_CODE": "1",
                "OPENCODE_DISABLE_EXTERNAL_SKILLS": "1",
                "OPENCODE_DB": str(root / "opencode.db"),
                "OPENCODE_DISABLE_MODELS_FETCH": "1",
                "OPENCODE_DISABLE_AUTOUPDATE": "1",
                "OPENCODE_PERMISSION": json.dumps(permission),
                "OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX": str(OUTPUT_TOKEN_MAX),
            })
            argv = [
                *self.command, "run", prompt, "--dir", str(workspace),
                "--model", selection, "--title", title, "--format", "json", "--thinking",
            ]
            if variant:
                argv.extend(("--variant", variant))
            process = subprocess.Popen(
                argv, cwd=workspace, env=child_env,
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                text=True, encoding="utf-8", errors="replace", start_new_session=True,
            )
            try:
                stdout, stderr = process.communicate("", timeout=timeout)
            except subprocess.TimeoutExpired:
                stdout, stderr = _stop_group(process)
                raise subprocess.TimeoutExpired(argv, timeout, output=stdout, stderr=stderr) from None
            except BaseException:
                _stop_group(process)
                raise
            else:
                _stop_group(process)
            return subprocess.CompletedProcess(argv, process.returncode, stdout, stderr)

    def _configuration(self, selection: str, workspace: Path, steps: int) -> dict:
        provider_id = selection.split("/", 1)[0]
        providers = self._snapshot.get("provider", {})
        if not isinstance(providers, dict) or provider_id not in providers:
            raise ValueError(f"V1 requires provider {provider_id!r} in the legacy 'provider' config map")
        provider = _normalise_provider(providers[provider_id])
        return {
            "model": selection,
            "provider": {provider_id: _absolute_file_references(provider, self.config_file.parent)},
            "enabled_providers": [provider_id],
            "agent": {"build": {"steps": steps}},
            "share": "disabled",
            "autoupdate": False,
        }


def _resolve_compatible_api_key(config: dict, inherited: Mapping[str, str]) -> None:
    """For an explicit OpenAI-compatible SDK, env lists are ordered key alternatives.

    Its SDK accepts one apiKey; V1 otherwise drops keys for multi-name env lists.
    Explicit apiKey (including empty) wins. Other SDKs retain their native contract,
    since their env lists can describe regions, profiles or multiple credentials.
    """
    provider_id, model_id = config["model"].split("/", 1)
    provider = config["provider"][provider_id]
    if provider.get("npm") != "@ai-sdk/openai-compatible":
        return
    options = provider.get("options", {})
    if not isinstance(options, dict):
        raise ValueError("Selected provider options must be an object")
    names = provider.get("env", [])
    if "apiKey" in options or len(names) < 2:
        return
    override = provider.get("models", {}).get(model_id, {}).get("provider", {})
    if not isinstance(override, dict):
        raise ValueError("Selected model provider must be an object")
    if override.get("npm", provider["npm"]) != provider["npm"]:
        return
    key = next((inherited[name] for name in names if inherited.get(name)), None)
    if key is None:
        raise ValueError("Pinned V1 OpenAI-compatible env alternatives have no nonempty value; set provider options.apiKey (an explicit empty string disables key authentication)")
    provider.setdefault("options", {})["apiKey"] = key


def _normalise_provider(provider: dict) -> dict:
    """Adapt supported V2 metadata without changing the provider snapshot or SDK."""
    if not isinstance(provider, dict):
        raise ValueError("Selected provider definition must be an object")
    provider = copy.deepcopy(provider)
    models = provider.get("models", {})
    if not isinstance(models, dict):
        raise ValueError("Selected provider models must be an object")
    for model in models.values():
        if not isinstance(model, dict):
            raise ValueError("Configured model definition must be an object")
        if "interleaved" not in model:
            continue
        interleaved = model["interleaved"]
        if interleaved is True:
            continue
        if interleaved is False:
            # The V1 config schema rejects false; omission has that runtime default.
            del model["interleaved"]
            continue
        if not isinstance(interleaved, dict) or interleaved.get("field") not in (
            "reasoning", "reasoning_content", "reasoning_details",
        ):
            raise ValueError("Unsupported model interleaved metadata for pinned V1")
        if interleaved["field"] != "reasoning":
            continue
        override = model.get("provider", {})
        if not isinstance(override, dict) or override.get("npm", provider.get("npm")) != "@ai-sdk/openai-compatible":
            raise ValueError("The reasoning interleaved alias requires explicit @ai-sdk/openai-compatible in pinned V1")
        # This SDK reads both response aliases but writes assistant reasoning_content.
        # V1's schema/transform only accepts that field or reasoning_details.
        interleaved["field"] = "reasoning_content"
    return provider


def _plugin_package(command: tuple[str, ...]) -> Path:
    try:
        package = Path(command[command.index("--cwd") + 1]).resolve(strict=True)
    except (ValueError, IndexError, OSError):
        raise ValueError("V1 command must include --cwd pointing to pinned packages/opencode") from None
    sdk = package.parent / "plugin"
    metadata = sdk / "package.json"
    if not metadata.is_file():
        raise ValueError("Pinned OpenCode plugin SDK is missing; finish strict runtime setup")
    manifest = json.loads(metadata.read_text(encoding="utf-8"))
    if manifest.get("name") != "@opencode-ai/plugin" or manifest.get("version") != "1.14.18":
        raise ValueError("Strict executor requires the OpenCode 1.14.18 plugin SDK")
    return sdk


def _seed_plugin_sdk(config_dir: Path, sdk: Path) -> None:
    # Pinned Npm.install checks node_modules and root lockfile dependency names.
    # Both point at the installed, pinned SDK instead of fetching an npm release.
    package = "@opencode-ai/plugin"
    dependency = {package: f"file:{sdk}"}
    modules = config_dir / "node_modules" / "@opencode-ai"
    modules.mkdir(parents=True)
    (modules / "plugin").symlink_to(sdk, target_is_directory=True)
    (config_dir / "package.json").write_text(
        json.dumps({"private": True, "type": "module", "dependencies": dependency}), encoding="utf-8"
    )
    (config_dir / "package-lock.json").write_text(json.dumps({
        "lockfileVersion": 3,
        "packages": {
            "": {"dependencies": dependency},
            f"node_modules/{package}": {"resolved": str(sdk), "link": True},
        },
    }), encoding="utf-8")
