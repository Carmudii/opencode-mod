"""Local project tasks for the unmodified Harness2 benchmark interface.

The CLI must fence model/configuration identity together with ``identity()`` before
resuming an output directory. This adapter never applies a rollout to its source.
"""

from __future__ import annotations

import fcntl
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Protocol, Sequence

from harness2.benchmarks.jobbench import _list_scripts
from harness2.core import runmark, tree
from harness2.core.proposer import _opencode_cost, _opencode_stdout
from harness2.core.spec import BenchSpec
from harness2.substrate.opencode import OpencodeSubstrate


SOURCE_EXCLUDES = frozenset({
    ".git", ".codegraph", ".venv", "node_modules", "Pods", "build",
    "__pycache__", ".pytest_cache",
    ".mypy_cache", ".ruff_cache", ".harness2", ".harness2-runtime",
    ".ocdata", ".ocstate", ".occonfig", ".occache", "runs", "output", "outputs",
})
_WORKSPACE_EXCLUDES = SOURCE_EXCLUDES - {"runs", "output", "outputs"}
_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]*\Z")


def _relative(value: str, *, label: str) -> str:
    if (
        not isinstance(value, str) or not value or "\\" in value
        or PurePosixPath(value).is_absolute()
        or any(part in ("", ".", "..") for part in value.split("/"))
        or any(character in value for character in "*?[]\x00")
    ):
        raise ValueError(f"{label} must be an explicit relative path without '..': {value!r}")
    return value


@dataclass(frozen=True)
class LocalTask:
    id: str
    domain: str
    prompt: str
    source_dir: Path
    deliverables: tuple[str, ...] = ()

    def __post_init__(self):
        for name, value in (("id", self.id), ("domain", self.domain)):
            if not isinstance(value, str) or not _NAME.fullmatch(value):
                raise ValueError(f"task {name} must be a nonempty filename-safe identifier")
        if not isinstance(self.prompt, str) or not self.prompt.strip():
            raise ValueError(f"task {self.id!r} needs a nonempty prompt")
        source = Path(self.source_dir).expanduser()
        if source.is_symlink():
            raise ValueError(f"task source cannot be a symlink: {source}")
        if not source.is_dir():
            raise ValueError(f"task source is not a directory: {source}")
        object.__setattr__(self, "source_dir", source.resolve())
        if not isinstance(self.deliverables, (tuple, list)):
            raise ValueError("deliverables must be a list of relative paths")
        declarations = tuple(_relative(path, label="deliverable") for path in self.deliverables)
        if len(declarations) != len(set(declarations)):
            raise ValueError("duplicate deliverable declarations")
        object.__setattr__(self, "deliverables", declarations)


class SolverRunner(Protocol):
    def __call__(
        self, *, workspace: Path, prompt: str, harness_dir: Path, timeout: int
    ) -> subprocess.CompletedProcess[str]: ...


def load_tasks(path: Path | str) -> list[LocalTask]:
    """Read {tasks: [{id, domain, prompt, source_dir, deliverables?}]} JSON."""
    path = Path(path).expanduser().resolve()
    try:
        document = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise ValueError(f"cannot read task manifest {path}: {exc}") from exc
    if not isinstance(document, dict) or set(document) != {"tasks"}:
        raise ValueError("task manifest must be an object containing only 'tasks'")
    if not isinstance(document["tasks"], list) or not document["tasks"]:
        raise ValueError("task manifest needs a nonempty 'tasks' array")
    tasks = []
    required = {"id", "domain", "prompt", "source_dir"}
    for row in document["tasks"]:
        if (
            not isinstance(row, dict) or not required <= row.keys()
            or row.keys() - required - {"deliverables"}
        ):
            raise ValueError(
                "each task needs id, domain, prompt, source_dir and optional deliverables"
            )
        if not isinstance(row["source_dir"], str) or not row["source_dir"].strip():
            raise ValueError("source_dir must be a nonempty path string")
        source = Path(row["source_dir"]).expanduser()
        tasks.append(LocalTask(
            row["id"], row["domain"], row["prompt"],
            source if source.is_absolute() else path.parent / source,
            row.get("deliverables", ()),
        ))
    _unique_tasks(tasks)
    return tasks


def _unique_tasks(tasks: Sequence[LocalTask]) -> None:
    if not tasks:
        raise ValueError("at least one local task is required")
    # Normalize admission keys for case-insensitive filesystems (including macOS),
    # while retaining the caller's spelling in task names and output paths.
    if len({task.id.casefold() for task in tasks}) != len(tasks):
        raise ValueError("duplicate task ids (case-insensitive)")
    domains = {task.domain for task in tasks}
    if len({domain.casefold() for domain in domains}) != len(domains):
        raise ValueError("domain names collide in a case-insensitive filesystem")


def _paths(
    root: Path, *, excluded: frozenset[str] = frozenset(),
    omit: tuple[Path, ...] = (), allow_symlinks: bool = False,
):
    if root.is_symlink():
        raise ValueError(f"symlink is not supported: {root}")
    if not root.is_dir():
        raise ValueError(f"directory is missing: {root}")
    for current, directories, files in os.walk(root, followlinks=False):
        directories[:] = sorted(
            name for name in directories
            if name not in excluded and Path(current, name) not in omit
        )
        for name in directories + sorted(files):
            path = Path(current, name)
            if path in omit or name in excluded:
                continue
            if path.is_symlink():
                if not allow_symlinks:
                    raise ValueError(f"symlink is not supported: {path}")
                yield path.relative_to(root).as_posix(), path, False
                continue
            mode = path.stat().st_mode
            if not (stat.S_ISDIR(mode) or stat.S_ISREG(mode)):
                raise ValueError(f"only regular files and directories are supported: {path}")
            yield path.relative_to(root).as_posix(), path, stat.S_ISDIR(mode)


def _fingerprint(root: Path, **kwargs) -> str:
    digest = hashlib.sha256(b"harness2-tree-v2\0")
    for relative, path, directory in _paths(root, **kwargs):
        if path.is_symlink():
            entry = ["symlink", relative, os.fsencode(os.readlink(path)).hex()]
        elif directory:
            entry = ["directory", relative]
        else:
            mode = path.stat().st_mode & 0o111
            content = hashlib.sha256()
            with path.open("rb") as source:
                for chunk in iter(lambda: source.read(1024 * 1024), b""):
                    content.update(chunk)
            entry = ["file", relative, mode, content.hexdigest()]
        # Frame typed records so binary contents cannot impersonate another entry.
        encoded = json.dumps(entry, separators=(",", ":"), ensure_ascii=True).encode("ascii")
        digest.update(len(encoded).to_bytes(8, "big"))
        digest.update(encoded)
    return digest.hexdigest()


def source_fingerprint(path: Path | str, *, exclude: Sequence[Path] = ()) -> str:
    """Digest task inputs, excluding repository metadata, caches and output trees."""
    path = Path(path).expanduser()
    if path.is_symlink():
        raise ValueError(f"task source cannot be a symlink: {path}")
    return _fingerprint(
        path.resolve(), excluded=SOURCE_EXCLUDES,
        omit=tuple(Path(item).resolve() for item in exclude),
    )


def adapter_identity(
    tasks: Sequence[LocalTask], base_harness: Path | str, *, runs_root: Path | None = None
) -> dict:
    """Read-only identity for the CLI's source/model/config/baseline resume fence."""
    _unique_tasks(tasks)
    return {
        "version": 1,
        "tasks": [
            {
                "id": task.id, "domain": task.domain,
                "prompt_sha256": hashlib.sha256(task.prompt.encode()).hexdigest(),
                "source_dir": str(task.source_dir),
                "source_fingerprint": source_fingerprint(
                    task.source_dir, exclude=(() if runs_root is None else (runs_root,))
                ),
                "deliverables": list(task.deliverables),
            }
            for task in tasks
        ],
        "base_harness": {
            "path": str(Path(base_harness).expanduser().absolute()),
            "fingerprint": _fingerprint(Path(base_harness).expanduser()),
        },
    }


def _copy(root: Path, destination: Path, **kwargs) -> None:
    destination.mkdir(parents=True, exist_ok=True)
    for relative, path, directory in _paths(root, **kwargs):
        target = destination / relative
        if directory:
            target.mkdir(parents=True, exist_ok=True)
        else:
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(path, target)


def _snapshot(source: Path, store: Path, fingerprint: str, **kwargs) -> Path:
    destination = store / fingerprint
    if destination.exists():
        if _fingerprint(destination) != fingerprint:
            raise ValueError(f"immutable snapshot changed: {destination}")
        return destination
    store.mkdir(parents=True, exist_ok=True)
    temporary = Path(tempfile.mkdtemp(prefix=".snapshot-", dir=store))
    try:
        _copy(source, temporary, **kwargs)
        if _fingerprint(temporary) != fingerprint:
            raise ValueError(f"source changed while its snapshot was being copied: {source}")
        temporary.rename(destination)
    finally:
        if temporary.exists():
            shutil.rmtree(temporary)
    return destination


def _read_json(path: Path) -> dict:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
        return value if isinstance(value, dict) else {}
    except (OSError, UnicodeError, json.JSONDecodeError):
        return {}


def _stream_error(stdout: str) -> str:
    errors = []
    for line in stdout.splitlines():
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(event, dict) and event.get("type") == "error":
            # Tool failures are recoverable; only top-level session error events
            # fail a rollout, even when the CLI exits zero or omits error details.
            errors.append(_opencode_stdout(line)[1] or "OpenCode emitted an error event")
    return "; ".join(errors)[-300:]


def _write_json(path: Path, value: dict) -> None:
    path.write_text(json.dumps(value, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def _artifact_path(run: Path, relative: str) -> Path:
    path = run / "artifacts" / _relative(relative, label="artifact")
    for part in (path, *path.parents):
        if part == run:
            break
        if part.is_symlink():
            raise ValueError(f"artifact cannot be a symlink: {part}")
    return path


class LocalTaskAdapter:
    def __init__(
        self, tasks: Sequence[LocalTask], *, spec: BenchSpec,
        base_harness: Path, runner: SolverRunner,
    ):
        _unique_tasks(tasks)
        self.spec = spec
        self.substrate = OpencodeSubstrate()
        self._tasks = {task.id: task for task in tasks}
        self._runner = runner
        self._root = spec.runs_root.expanduser().resolve()
        for task in tasks:
            if task.source_dir.is_relative_to(self._root):
                raise ValueError("task source cannot equal or be inside the run output directory")
        baseline = Path(base_harness).expanduser().absolute()
        if self._root.is_relative_to(baseline):
            raise ValueError("base harness cannot contain the run output directory")
        if not tree.is_tree(self.substrate.surface(), baseline):
            raise ValueError(f"base harness has no OpenCode always-on files: {baseline}")
        self._identity = adapter_identity(tasks, baseline, runs_root=self._root)
        store = self._root / "local-snapshots"
        self._base = _snapshot(
            baseline, store / "harness", self._identity["base_harness"]["fingerprint"]
        )
        self._sources = {}
        self._task_identities = {item["id"]: item for item in self._identity["tasks"]}
        for task in tasks:
            self._sources[task.id] = _snapshot(
                task.source_dir, store / "sources",
                self._task_identities[task.id]["source_fingerprint"],
                excluded=SOURCE_EXCLUDES, omit=(self._root,),
            )

    def identity(self) -> dict:
        """Identity of the frozen inputs actually used by this adapter."""
        return json.loads(json.dumps(self._identity))

    def tasks(self, split: str = "all") -> list[str]:
        if split != "all":
            raise ValueError("local task manifests support only split='all'")
        return list(self._tasks)

    def domain_of(self, task_id: str) -> str:
        return self._tasks[task_id].domain

    def task_prompt(self, task_id: str) -> str:
        return self._tasks[task_id].prompt

    def task_files(self, task_id: str) -> Path:
        snapshot = self._sources[task_id]
        if _fingerprint(snapshot) != self._task_identities[task_id]["source_fingerprint"]:
            raise ValueError(f"immutable source snapshot changed: {snapshot}")
        return snapshot

    def base_harness(self) -> Path:
        if _fingerprint(self._base) != self._identity["base_harness"]["fingerprint"]:
            raise ValueError(f"immutable base snapshot changed: {self._base}")
        return self._base

    def validate_tree(self, harness: dict[str, str]) -> None:
        # Core owns c1..c8 validation; local tasks add no restrictions on that surface.
        pass

    def execute(
        self, task_id: str, harness_dir: Path | None, run_id: str, *, timeout: int | None = None
    ) -> Path:
        task = self._tasks[task_id]
        source = self.task_files(task_id)
        harness = Path(harness_dir) if harness_dir is not None else self.base_harness()
        wall = int(timeout if timeout is not None else self.spec.channels["proposer"].timeout)
        if wall < 1:
            raise ValueError("rollout timeout must be positive")
        request = {
            "run_id": run_id, "task": self._task_identities[task_id],
            "harness_fingerprint": _fingerprint(harness), "timeout": wall,
            "installed_helpers": [
                f"scripts/{script.name}" for script in _list_scripts(harness)
                if not (source / "scripts" / script.name).is_file()
            ],
        }
        location = self._root / "local-runs" / _relative(run_id, label="run_id")
        location.mkdir(parents=True, exist_ok=True)
        with (location / ".lock").open("w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            attempts = sorted(
                path for path in location.glob("attempt-*")
                if path.is_dir() and path.name[8:].isdigit()
            )
            for attempt in reversed(attempts):
                if (
                    _read_json(attempt / "request.json") == request
                    and self.artifacts_intact(attempt)
                ):
                    return attempt
            number = max((int(path.name[8:]) for path in attempts), default=0) + 1
            run = location / f"attempt-{number:04d}"
            run.mkdir()
            _write_json(run / "request.json", request)
            _copy(source, run / "workspace")
            _copy(harness, run / "harness")
            if _fingerprint(run / "harness") != request["harness_fingerprint"]:
                raise ValueError("candidate harness changed while being copied")
            try:
                result = self._runner(
                    workspace=run / "workspace", harness_dir=run / "harness",
                    prompt=task.prompt, timeout=wall,
                )
            except Exception as exc:
                self._record(run, getattr(exc, "stdout", ""), getattr(exc, "stderr", ""),
                             None, f"{type(exc).__name__}: {exc}")
                raise
            error = _stream_error(result.stdout or "")
            self._record(run, result.stdout, result.stderr, result.returncode, error)
            if result.returncode != 0:
                raise subprocess.CalledProcessError(
                    result.returncode, result.args, output=result.stdout, stderr=result.stderr
                )
            if error:
                raise RuntimeError(f"OpenCode rollout failed: {error}")
            try:
                artifacts, complete = self._capture(task, run, set(request["installed_helpers"]))
                status = _read_json(run / "result.json")
                status.update(artifacts=artifacts, delivered=complete)
                _write_json(run / "result.json", status)
                if complete:
                    runmark.mark_complete(
                        run, run_id=run_id, harness_dir=run / "harness",
                        extra={"output_fingerprint": self._output_fingerprint(run)},
                    )
            except Exception as exc:
                status = _read_json(run / "result.json")
                status.update(delivered=False, error=f"{type(exc).__name__}: {exc}")
                _write_json(run / "result.json", status)
                raise
            return run

    def _record(self, run: Path, stdout, stderr, returncode: int | None, error: str) -> None:
        def text(value):
            if isinstance(value, bytes):
                return value.decode("utf-8", errors="replace")
            return value or ""

        (run / "stdout.jsonl").write_text(text(stdout), encoding="utf-8")
        (run / "stderr.txt").write_text(text(stderr), encoding="utf-8")
        _write_json(run / "result.json", {
            "returncode": returncode, "error": error, "delivered": False,
            "artifacts": [], "cost_usd": _opencode_cost(text(stdout)),
        })

    def _capture(
        self, task: LocalTask, run: Path, installed_helpers: set[str]
    ) -> tuple[list[str], bool]:
        artifacts = []
        complete = True
        if not task.deliverables:
            answer, _error = _opencode_stdout((run / "stdout.jsonl").read_text(encoding="utf-8"))
            if answer.strip():
                (run / "artifacts").mkdir()
                (run / "artifacts/answer.md").write_text(answer, encoding="utf-8")
                return ["answer.md"], True
            return [], False
        for declaration in task.deliverables:
            source = run / "workspace" / declaration
            for part in (source, *source.parents):
                if part == run:
                    break
                if part.is_symlink():
                    raise ValueError(f"deliverable cannot be a symlink: {part}")
            # Explicit code files may be empty; the conventional answer needs text.
            if declaration.casefold() == "output/answer.md" and (
                not source.is_file() or not source.read_text(encoding="utf-8").strip()
            ):
                complete = False
            files = []
            if source.is_file():
                files = [source]
            elif source.is_dir():
                files = [
                    path for _rel, path, directory in _paths(source)
                    if not directory
                    and path.relative_to(run / "workspace").as_posix() not in installed_helpers
                ]
            if not files or (source.is_dir() and not any(path.stat().st_size for path in files)):
                complete = False
            for path in files:
                relative = path.relative_to(run / "workspace").as_posix()
                target = run / "artifacts" / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(path, target)
                artifacts.append(relative)
        return sorted(set(artifacts)), complete

    def _output_fingerprint(self, run: Path) -> str:
        # Keep artifacts, logs, request and harness strict. Only the workspace may
        # contain build-tool links/caches; output directories still affect identity.
        workspace = run / "workspace"
        evidence = _fingerprint(run, omit=(run / runmark.MARK, workspace))
        working = _fingerprint(workspace, excluded=_WORKSPACE_EXCLUDES, allow_symlinks=True)
        return hashlib.sha256(f"{evidence}\0{working}".encode()).hexdigest()

    def artifacts_intact(self, run_dir: Path) -> bool:
        marker = runmark.read_mark(run_dir)
        if (
            not isinstance(marker, dict) or not marker.get("output_fingerprint")
            or not self.delivered(run_dir)
        ):
            return False
        try:
            run = Path(run_dir)
            return (
                marker["output_fingerprint"] == self._output_fingerprint(run)
                and runmark.is_complete(run, harness_dir=run / "harness")
            )
        except (OSError, ValueError):
            return False

    def delivered(self, run_dir: Path) -> bool:
        run = Path(run_dir)
        status = _read_json(run / "result.json")
        if status.get("returncode") != 0 or status.get("error") or not status.get("delivered"):
            return False
        artifacts = status.get("artifacts")
        if not isinstance(artifacts, list) or not artifacts:
            return False
        try:
            return all(_artifact_path(run, relative).is_file() for relative in artifacts)
        except (OSError, ValueError):
            return False

    def trajectory(self, run_dir: Path, *, obs_trunc: int) -> str:
        rendered = self.substrate.read_trajectory(
            Path(run_dir) / "stdout.jsonl", obs_trunc=obs_trunc, max_chars=sys.maxsize
        )
        status = _read_json(Path(run_dir) / "result.json")
        if status.get("error") or status.get("returncode") != 0:
            error = status.get("error") or f"process exit {status.get('returncode')}"
            rendered += f"\n[ERROR] {error}"
        return rendered

    def deliverable_files(self, run_dir: Path) -> dict[str, str]:
        run = Path(run_dir)
        status = _read_json(run / "result.json")
        if status.get("returncode") != 0 or status.get("error"):
            return {}
        result = {}
        for relative in status.get("artifacts", []):
            path = _artifact_path(run, relative)
            data = path.read_bytes()
            try:
                result[relative] = data.decode("utf-8")
            except UnicodeDecodeError:
                result[relative] = (
                    f"(binary artifact: {len(data)} bytes, "
                    f"sha256 {hashlib.sha256(data).hexdigest()})"
                )
        return result

    def deliverable_text(self, run_dir: Path) -> str:
        return "\n\n".join(
            f"# {name}\n\n{body}" for name, body in self.deliverable_files(run_dir).items()
        )

    def score(self, run_dir: Path, task_id: str) -> None:
        # No hidden evaluator runs during refinement or supplies synthetic grades.
        return None
