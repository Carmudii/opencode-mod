"""Local-project entrypoint; orchestration stays in the pinned Harness2 core."""

from __future__ import annotations

import argparse
import contextlib
import dataclasses
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from datetime import datetime, timezone

from harness2.core import schedule, tree
from harness2.core.spec import BenchPrompts, BenchSpec, ChannelSpec
from harness2.substrate.opencode import OPENCODE_SURFACE

from .executor import OpenCodeExecutor, _read_config, _stop_group
from .local import LocalTask, LocalTaskAdapter, adapter_identity, load_tasks
from .proposer import OpenCodeProposer
from .provenance import verify_runtime, verify_upstream


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--settings", type=Path, default=Path.home() / ".config/opencode/harness2.json")
    parser.add_argument("--config", type=Path, help="read-only provider configuration (JSON or JSONC)")
    parser.add_argument("--runtime", choices=("upstream", "v2"), default="upstream", help="upstream preserves the original V1 plugin API; v2 is an explicit adapted mode")
    parser.add_argument("--opencode", type=Path, help="native executable for --runtime v2, not a shell alias")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("doctor", help="verify the upstream pin, runtime, and configuration without inference")
    demo = commands.add_parser("demo", help="run the original offline Harness2 demonstration")
    demo.add_argument("--output", type=Path, required=True)
    demo.add_argument("--k", type=int, default=2)
    demo.add_argument("--mode", choices=("parallel", "sequential", "both"), default="both")
    run = commands.add_parser("run", help="adapt a harness using isolated copies of a local project")
    source = run.add_mutually_exclusive_group(required=True)
    source.add_argument("--tasks", type=Path, help="JSON task manifest; paths are relative to the manifest")
    source.add_argument("--project", type=Path)
    run.add_argument("message", nargs="?", help="task instruction, or use --prompt-file")
    run.add_argument("--prompt-file", type=Path)
    run.add_argument("--output", type=Path, required=True, help="experiment directory outside the source project; repeat to resume")
    run.add_argument("--harness", type=Path, help="initial c1..c8 tree; defaults to a minimal local-project harness")
    run.add_argument("--mode", choices=("parallel", "sequential", "both"), default="both")
    run.add_argument("--k", type=int, default=1)
    run.add_argument("--workers", type=int, default=1, help="concurrent domains; upstream recursion concurrency is unchanged")
    run.add_argument("--seed", type=int)
    run.add_argument("--solver", help="provider/model (default: OpenCode config model)")
    run.add_argument("--improver", help="provider/model (default: solver)")
    run.add_argument("--selector", help="provider/model (default: improver)")
    run.add_argument("--steps", type=int, default=120)
    run.add_argument("--timeout", type=int, default=3600, help="seconds per model session")
    run.add_argument("--effort", default="high", help="native model variant; empty string selects provider default")
    run.add_argument("--dry-run", action="store_true", help="validate and show the plan without model calls or output writes")
    report = commands.add_parser("report", help="print the saved sweep report")
    report.add_argument("output", type=Path)
    return parser


def _runtime(args: argparse.Namespace) -> tuple[tuple[str, ...], Path, dict]:
    settings = _read_config(args.settings) if args.settings.exists() else {}
    if not isinstance(settings, dict):
        raise ValueError("Harness2 settings must be a JSON object.")
    config = (args.config or Path(settings.get("config", Path.home() / ".config/opencode/opencode.json"))).expanduser().resolve()
    if args.opencode and args.runtime != "v2":
        raise ValueError("--opencode selects a V2 binary and requires --runtime v2. The default uses the pinned upstream runtime.")
    key = "command" if args.runtime == "upstream" else "native_command"
    command = (str(args.opencode.expanduser().resolve()),) if args.opencode else tuple(settings.get(key, ()))
    if not command or any(not isinstance(part, str) or not part for part in command):
        raise ValueError("Run script/setup-harness2.py first, or explicitly select --runtime v2 --opencode PATH.")
    data = _read_config(config)
    if not isinstance(data, dict) or any(not isinstance(data.get(key, {}), dict) for key in ("provider", "providers")):
        raise ValueError("Provider configuration must be a JSON object.")
    for key in ("provider", "providers"):
        for provider in data.get(key, {}).values():
            if not isinstance(provider, dict):
                raise ValueError("Provider definitions must be JSON objects.")
            names = provider.get("env", [])
            if not isinstance(names, list) or any(not isinstance(name, str) or not name for name in names):
                raise ValueError("Provider env must be a list of nonempty environment variable names.")
    return command, config, data


def _version(command: tuple[str, ...], runtime: str) -> str:
    if runtime == "upstream":
        verify_runtime(command)
    with tempfile.TemporaryDirectory(prefix="harness2-doctor-") as temporary:
        root = Path(temporary)
        environment = {key: value for key, value in os.environ.items() if not key.startswith("OPENCODE_")}
        environment.update({
            "PWD": str(root), "XDG_CONFIG_HOME": str(root / "config"),
            "XDG_DATA_HOME": str(root / "data"), "XDG_STATE_HOME": str(root / "state"),
            "XDG_CACHE_HOME": str(root / "cache"), "OPENCODE_CONFIG_DIR": str(root / "config/opencode"),
            "OPENCODE_TEST_HOME": str(root), "OPENCODE_DISABLE_MODELS_FETCH": "1",
            "OPENCODE_DISABLE_PROJECT_CONFIG": "1", "OPENCODE_CONFIG_PROJECT_DISABLE": "1",
        })
        process = subprocess.Popen([*command, "--version"], cwd=root, env=environment, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True)
        try:
            stdout, _stderr = process.communicate(timeout=60 if runtime == "upstream" else 30)
        except subprocess.TimeoutExpired:
            raise RuntimeError("OpenCode startup check timed out. Check the isolated runtime installation and retry.") from None
        finally:
            _stop_group(process)
    version = stdout.strip().removeprefix("opencode v")
    # The pinned source entrypoint reports "local" until compiled; provenance above
    # checks the actual commit, official patch and Bun version independently.
    valid = version in ("local", "1.14.18") if runtime == "upstream" else version.startswith("2.")
    if process.returncode or not valid:
        raise RuntimeError(f"The {runtime} runtime did not report its supported OpenCode version.")
    return "1.14.18 (pinned source; CLI reports local)" if runtime == "upstream" and version == "local" else version


def _digest(value: object) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def _configuration_hash(config: dict, config_file: Path) -> str:
    definitions = {key: config.get(key, {}) for key in ("provider", "providers")}
    references = {}

    def visit(value):
        if isinstance(value, dict):
            for item in value.values():
                visit(item)
        elif isinstance(value, list):
            for item in value:
                visit(item)
        elif isinstance(value, str):
            for environment, shell, filename in re.findall(r"\{env:([^}]+)\}|\$\{([^}]+)\}|\{file:([^}]+)\}", value):
                if environment or shell:
                    name = environment or shell
                    references["env:" + name] = os.environ.get(name)
                if filename:
                    path = Path(filename).expanduser()
                    if not path.is_absolute():
                        path = config_file.parent / path
                    references["file:" + filename] = hashlib.sha256(path.read_bytes()).hexdigest()

    visit(definitions)
    for providers in definitions.values():
        for provider in providers.values():
            for name in provider.get("env", ()):
                references["env:" + name] = os.environ.get(name)
    # Only the combined digest is persisted; referenced credentials never enter reports.
    return _digest({"definitions": definitions, "references": references})


def _runtime_fingerprint(command: tuple[str, ...]) -> str:
    entrypoint = None
    if len(command) == 6 and command[1:3] == ("run", "--cwd") and command[4:] == ("--conditions=browser", "src/index.ts"):
        entrypoint = Path(command[3]) / command[5]
    values = []
    for index, part in enumerate(command):
        # Managed commands use absolute paths except Bun's entrypoint, which is
        # relative to --cwd. Never hash coincidentally named caller-project files.
        path = entrypoint if index == 5 and entrypoint is not None else Path(part)
        if path.is_absolute() and path.is_file():
            with path.open("rb") as stream:
                values.append((part, hashlib.file_digest(stream, "sha256").hexdigest()))
        else:
            values.append((part, None))
    return _digest(values)


def _tasks(args: argparse.Namespace) -> list[LocalTask]:
    if args.tasks:
        if args.message is not None or args.prompt_file:
            raise ValueError("--tasks already supplies instructions; use --project with --prompt-file or MESSAGE instead.")
        return load_tasks(args.tasks.expanduser().resolve())
    if bool(args.prompt_file) == (args.message is not None):
        raise ValueError("With --project, supply exactly one of --prompt-file or MESSAGE.")
    prompt = args.prompt_file.read_text(encoding="utf-8") if args.prompt_file else args.message
    if not prompt.strip():
        raise ValueError("The task instruction must not be empty.")
    return [LocalTask("task", "project", prompt, args.project.expanduser().resolve(), ("output/answer.md",))]


def _base_tree(args: argparse.Namespace) -> dict[str, str]:
    if args.harness:
        if not args.harness.is_dir():
            raise ValueError("--harness must name an existing c1..c8 directory.")
        rejected = []
        value = tree.read_tree(OPENCODE_SURFACE, args.harness, rejected=rejected)
        if rejected:
            raise ValueError("Initial harness has files outside the upstream editable surface: " + ", ".join(rejected[:8]))
        return value
    return {
        "systemprompt.md": "Complete the requested project task. Inspect the existing files and relevant instructions first. Verify your changes and write the final response to output/answer.md, including checks performed and remaining limitations.\n",
        "guardrails.md": "Work in the provided workspace. Preserve unrelated existing changes.\n",
        "LongTermMEMORY.md": "",
        "tool_descriptions/tool_guidance.md": "",
    }


@contextlib.contextmanager
def _locked_output(output: Path):
    output.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (output / ".lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise RuntimeError("This experiment is already running. Wait for it to finish before resuming.") from exc
        yield


def _identity(output: Path, identity: dict) -> None:
    path = output / "identity.json"
    if path.exists():
        if json.loads(path.read_text()) != identity:
            raise ValueError("Experiment inputs changed (project, harness, model, configuration, or runtime). Choose a new --output directory; cached results were not reused.")
        return
    if any(p.name != ".lock" for p in output.iterdir()):
        raise ValueError("Output already contains files without a matching experiment identity. Choose an empty --output directory.")
    path.write_text(json.dumps(identity, indent=2) + "\n", encoding="utf-8")


def _run(args: argparse.Namespace, provenance: dict) -> int:
    if min(args.k, args.workers, args.steps, args.timeout) < 1:
        raise ValueError("--k, --workers, --steps, and --timeout must be positive.")
    command, config_file, config = _runtime(args)
    tasks = _tasks(args)
    output = args.output.expanduser().resolve()
    for task in tasks:
        if output == task.source_dir or output.is_relative_to(task.source_dir):
            raise ValueError("--output must be outside every source project to avoid recursive snapshots.")
    if args.runtime == "upstream":
        from .upstream_executor import UpstreamExecutor
        executor = UpstreamExecutor(command=command, config_file=config_file)
    else:
        executor = OpenCodeExecutor(command=command, config_file=config_file)
    solver = args.solver or executor._selection("", "")
    improver = args.improver or solver
    selector = args.selector or improver
    for model in (solver, improver, selector):
        if not isinstance(model, str) or "/" not in model or not all(model.split("/", 1)):
            raise ValueError("Each model must be provider/model. Set --solver or the model in the provider config.")
    channels = {
        role: ChannelSpec("opencode", model, effort=args.effort, steps=args.steps, timeout=args.timeout)
        for role, model in (("solver", solver), ("proposer", improver), ("selector", selector))
    }
    spec = BenchSpec(
        name="local", runs_root=output / "rollouts", install_mode="workspace_agents_md",
        prompts=BenchPrompts(
            work="Complete the requested software project task using the supplied source files.",
            inv_levers="Reliable inspection, editing, verification, and clear final artifacts.",
            dom_levers="Project conventions, tooling, and recurring implementation knowledge.",
            yardstick="Correct, complete, maintainable work backed by relevant checks.",
            domain_guidance="Carry useful lessons between related tasks while preserving their independent workspaces.",
        ),
        channels=channels, allow_subagents=True,
    )
    def execute(*, workspace: Path, prompt: str, harness_dir: Path, timeout: int):
        return executor.run(workspace, prompt, solver, timeout=timeout, steps=args.steps, effort=args.effort, harness_dir=harness_dir)

    base = _base_tree(args)
    tree.validate(OPENCODE_SURFACE, base, allow_subagents=True, reserved_scripts=spec.reserved_scripts)
    with tempfile.TemporaryDirectory(prefix="harness2-plan-") as temporary:
        staged = tree.write_tree(OPENCODE_SURFACE, base, Path(temporary))
        inputs = adapter_identity(tasks, staged, runs_root=spec.runs_root)
        inputs["base_harness"].pop("path")
    modes = ("agg", "seq") if args.mode == "both" else (("agg",) if args.mode == "parallel" else ("seq",))
    identity = {
        "format": 1, "upstream": provenance["commit"], "tasks": inputs,
        "channels": {name: dataclasses.asdict(channel) for name, channel in channels.items()},
        "config_hash": _configuration_hash(config, config_file), "runtime": _runtime_fingerprint(command),
        "adapter_hash": _digest({p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(Path(__file__).parent.glob("*.py"))}),
        "harness": _digest(base), "k": args.k, "modes": list(modes), "seed": args.seed, "runtime_kind": args.runtime,
    }
    plan = {"output": str(output), "runtime": args.runtime, "models": {"solver": solver, "improver": improver, "selector": selector}, "tasks": [task.id for task in tasks], "modes": list(modes), "k": args.k, "upstream": provenance["commit"]}
    if args.dry_run:
        print(json.dumps(plan, indent=2))
        return 0
    _version(command, args.runtime)
    with _locked_output(output):
        _identity(output, identity)
        tree.write_tree(OPENCODE_SURFACE, base, output / "base-harness")
        adapter = LocalTaskAdapter(tasks, spec=spec, base_harness=output / "base-harness", runner=execute)
        captured = adapter.identity()
        captured["base_harness"].pop("path")
        if captured != inputs:
            raise ValueError("Project inputs changed while preparing the experiment. Choose a new --output directory.")
        prop = OpenCodeProposer(channels["proposer"], audit_dir=output / "audit" / "proposer", executor=executor)
        select = OpenCodeProposer(channels["selector"], audit_dir=output / "audit" / "selector", executor=executor)
        print(json.dumps(plan, indent=2), flush=True)
        report = schedule.run_sweep(
            args.k, adapter=adapter, prop=prop, selector_prop=select,
            runs_root=output / "runs", library_root=output / "library",
            modes=modes, seed=args.seed, domain_parallel=args.workers,
        )
        report["integration"] = {"upstream": provenance, "completed_at": datetime.now(timezone.utc).isoformat()}
        (output / "report.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        failed = sum(row.get("failed", 0) + bool(row.get("error")) for row in report["domains"])
        print(f"Report: {output / 'report.json'}; failed: {failed}", flush=True)
        return int(failed > 0)


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    try:
        provenance = verify_upstream()
        if args.command == "demo":
            from harness2.cli.demo import main as demo
            return demo(["--output", str(args.output), "--k", str(args.k), "--mode", args.mode])
        if args.command == "report":
            print((args.output / "report.json").read_text(encoding="utf-8"))
            return 0
        if args.command == "doctor":
            command, config_file, config = _runtime(args)
            print(json.dumps({"upstream": provenance, "runtime": args.runtime, "opencode": _version(command, args.runtime), "original_plugin_api": args.runtime == "upstream", "config": str(config_file), "model": config.get("model"), "inference_performed": False}, indent=2))
            return 0
        return _run(args, provenance)
    except (ValueError, OSError, RuntimeError, subprocess.SubprocessError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
