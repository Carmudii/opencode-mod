# Derived from Google LLC's Harness2 transport, licensed under Apache-2.0.
# The session algorithm remains inherited from the pinned upstream Proposer.

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Protocol
import subprocess

from harness2.core.proposer import Proposer, _opencode_cost, _opencode_stdout, _strip_oc_banner

from .local import _stream_error


class Executor(Protocol):
    def run(self, workspace: Path, prompt: str, model: str, **options) -> subprocess.CompletedProcess[str]: ...


@dataclass
class OpenCodeProposer(Proposer):
    """Keep the upstream retry/cache/harvest algorithm, with stricter transport checks.

    Unlike the upstream transport, failed sessions cannot supply successful partial
    answers. This boundary check intentionally differs; the core method is unchanged.
    """

    executor: Executor = field(kw_only=True)

    def _opencode(self, cwd: Path, mission: str, system: str, wall: int) -> tuple[str, float, str]:
        (cwd / "MISSION.md").write_text(
            (f"{system}\n\n---\n\n" if system else "") + mission, encoding="utf-8"
        )
        out = cwd / "output"
        out.mkdir(exist_ok=True)
        prompt = (
            "Read MISSION.md first. Do what it asks. Reply with the requested output as "
            "your final message AND save it verbatim to output/answer.md."
        )
        try:
            result = self.executor.run(
                cwd,
                prompt,
                self.spec.model,
                timeout=wall,
                steps=self.spec.steps,
                effort=self.spec.effort or "",
                env=self.env(),
            )
        except subprocess.TimeoutExpired as exc:
            stdout = exc.output or ""
            if isinstance(stdout, bytes):
                stdout = stdout.decode("utf-8", errors="replace")
            # Preserve completed-step costs through the unchanged retry/failure path.
            return "", _opencode_cost(stdout), f"timeout after {wall}s"
        cost = _opencode_cost(result.stdout)
        error = _stream_error(result.stdout or "")
        tail = _strip_oc_banner(result.stderr or "").strip()[-300:]
        if result.returncode != 0 or error:
            return "", cost, f"rc={result.returncode}: {error or tail or 'process failed'}"
        answer = out / "answer.md"
        if answer.is_file() and answer.read_text(errors="replace").strip():
            return answer.read_text(errors="replace"), cost, ""
        text, error = _opencode_stdout(result.stdout)
        if text.strip():
            return text, cost, ""
        return "", cost, f"rc={result.returncode}: {error or tail or 'empty reply'}"
