# Harness² in OpenCode Mod

This optional runner connects Google Research's [Harness²](https://github.com/google-research/harness2)
to local project tasks and exposes `/harness` in the OpenCode V2 terminal.

The default experimental runtime preserves the original OpenCode plugin API.
It uses Harness² commit `1cfe254e8d25b15f37048c3730134686abe60335`, OpenCode
`1.14.18` at `23fb5e0516c99ac04a1aa46c193efda2e1b9bb24`, Bun `1.3.11`,
and Harness²'s own `opencode-compat.diff`. The 39 upstream Python source files
are checked against their SHA-256 hashes before running. Additional importable
modules and symlinked source paths are rejected. The core is not patched.

Parallel and sequential recursion, proposal/rollout budgets, selection,
reflection, experience libraries, validation, retries, and proposal caching
are the original implementation. All eight editable components remain available,
including V1 plugin factories. The additions are a local-project adapter,
private runtime/configuration boundaries, provenance checks, and a launcher.

The transport intentionally rejects failed sessions before accepting partial
answers, so a connection error cannot become a successful cached proposal.
This is stricter than the pinned upstream transport; its retry, cache and
harvest algorithms remain unchanged.
Completed-step usage captured before a timeout is retained in retry/failure costs.
Usage that was never received from an unfinished step remains unknown.

This is implementation parity for that pinned method and plugin API, not a
claim that different models, datasets or OpenCode versions produce identical
answers. Local software tasks are a new benchmark adapter; the published
JobBench, WorkBuddy and LAB environments are not installed by this setup.

## Install

Requirements: Git, authenticated `gh`, Node.js 24/npm, Python 3.9+ for the installer,
and [uv](https://docs.astral.sh/uv/getting-started/installation/). The installer
creates a private Python 3.12 environment and installs the pinned experimental
Bun/OpenCode toolchain. It does not replace the main OpenCode executable or service.

From the maintained fork checkout, after building/installing the V2 fork as
described in [MODIFICATIONS.md](../../MODIFICATIONS.md):

```sh
python3 script/setup-harness2.py --opencode "$HOME/.local/bin/opencode-mod"
"$HOME/.local/bin/opencode-harness2" doctor
```

Use `--uv /path/to/uv` if uv is not on PATH. Optional installer destinations are
`--root`, `--bin-dir`, `--config-dir`, and `--config`. The installer and runner accept
JSON or JSONC (comments and trailing commas) for provider configuration and existing
runtime settings. Provider configuration remains read only. The installer updates
its managed `harness2.json` settings as JSON; the runner reads `--config` and
`--settings` without rewriting either file. Defaults are:

| Item | Location |
| --- | --- |
| Python, upstream checkout, experimental runtime | `~/.cache/opencode/harness2/` |
| Launcher | `~/.local/bin/opencode-harness2` |
| Nonsecret runtime paths | `~/.config/opencode/harness2.json` |
| Provider settings, read only | `~/.config/opencode/opencode.json` |
| OpenCode command | `~/.config/opencode/commands/harness.md` |

Re-run the installer after updating this fork. It refuses an unexpected upstream
revision or modified pinned runtime instead of resetting your changes. The
editable installation refers to this checkout, so keep it at its installed path.
Provider configuration and managed output files must have separate destinations;
overlapping paths, including aliases, are rejected before installation starts.
Reopen the terminal UI if `/harness` is not yet listed; no service restart is needed.

## Use

In OpenCode:

```text
/harness Fix the parser's handling of empty input and verify the result.
```

The command instructs the agent to invoke the installed runner, track its job,
and inspect the selected workspace and report. It does not replace the algorithm
with a conversational approximation or apply an experimental prompt globally.

Run the original deterministic demonstration without model inference:

```sh
"$HOME/.local/bin/opencode-harness2" demo --output /tmp/harness2-demo --k 2
```

For a real task, put the instructions in a UTF-8 file and choose a fresh output
directory outside the project:

```sh
"$HOME/.local/bin/opencode-harness2" run \
  --project /path/to/project --prompt-file /path/to/task.txt \
  --output /path/to/experiments/parser-fix --mode both --k 1
```

Add `--dry-run` to validate and display the plan without model calls or persistent
output writes. Real runs use the configured model endpoint. The upstream per-mode
budget is `4k` solver rollouts and `3k` proposal sessions; selection and reflection
can add sessions, and the two modes share their initial base rollouts. `--workers`
controls concurrent domains; it does not redefine the upstream recursion budget.

The solver defaults to `model` in the provider JSON, the improver to the solver,
and the selector to the improver. Both `provider/model` strings and native V2 model
objects with `providerID`, `model`, and optional `variant` are accepted as defaults.
Override roles independently:

```sh
"$HOME/.local/bin/opencode-harness2" run \
  --tasks /path/to/tasks.json --output /path/to/experiments/run-2 \
  --solver provider/model --improver provider/model --selector provider/model \
  --mode parallel --k 2 --timeout 3600 --steps 120 --effort high
```

Provider definitions and their credentials must be present in the supplied JSON/JSONC
or referenced environment/files. The runner does not copy the main authentication
database. Use `--effort ''` when the provider has no named reasoning variant.
Configuration options before `run` include `--settings` and `--config`.

For an explicitly configured `@ai-sdk/openai-compatible` provider, the V1 adapter
maps the V2 `interleaved.field: "reasoning"` alias to `reasoning_content` while
preserving the reasoning text. Multiple provider `env` names are ordered API-key
alternatives for this SDK; an explicit `options.apiKey`, including an empty string,
takes precedence. Other SDKs retain their native credential semantics.

## Tasks, results, and resume

A manifest can carry several ordered tasks in a domain so the upstream library
can transfer lessons between them. Paths are relative to the manifest:

```json
{
  "tasks": [
    {
      "id": "parser-empty-input",
      "domain": "parser",
      "prompt": "Fix empty input. Run the relevant checks and record them in output/answer.md.",
      "source_dir": "../project",
      "deliverables": ["src/parser.py", "tests/test_parser.py", "output/answer.md"]
    }
  ]
}
```

Declare code files/directories as deliverables when selection should inspect their
contents. With `--project`, the default deliverable is `output/answer.md`; all
workspace edits are still retained. Empty deliverable lists capture the final
agent text. Binary artifacts are retained but represented to selection by metadata.
Explicit code files may be empty (for example `__init__.py`); the conventional
`output/answer.md` still requires nonblank text. Task IDs and distinct domain names
must also be unique ignoring case, keeping results portable to macOS filesystems.

Each rollout starts from an immutable source snapshot. `.git`, virtual environments,
CodeGraph metadata (`.codegraph`), dependencies (`node_modules`, `Pods`), generated
build output (`build`), Python caches and runtime/output directories (`runs`, `output`,
`outputs`, `.harness2`, `.harness2-runtime`, `.ocdata`, `.ocstate`, `.occonfig`,
`.occache`) are excluded by name at any depth, even when they are symlinks; their
targets are not copied. Other source symlinks and all declared artifact symlinks
are rejected. Git ignore rules are not applied wholesale: project files needed
to build may be ignored by Git but must remain available to the experiment.
Build caches are excluded from resume fingerprints; other workspace symlinks are
hashed without following their targets. Installed harness helpers do not satisfy
a directory deliverable on their own.
Project instructions are retained in the copy. A project that needs dependencies
must install them inside the experimental workspace. Source changes are never
automatically copied back.

`report.json` contains the upstream sweep report. Task summaries under `runs/`
identify `selections.<mode>.chosen_run_dir`; its `workspace/` contains the selected
changes, with `artifacts/`, trajectory, status and completion evidence beside it.
`library/` contains the upstream experience and adopted harnesses. Review and test
the chosen changes before applying them to the original project.

Repeat exactly the same command and output directory to resume. The runner rejects
changed task inputs, models, provider configuration, runtime, harness, or adapter
code before reusing cached results. Concurrent owners of one experiment are
rejected. Using the same absolute input/output paths from another working directory
does not change the runtime identity. Invalid completion markers cause a new attempt
instead of being accepted as cached success. Failed attempt directories remain
available for diagnosis.

## Runtime boundaries

The main OpenCode V2 model, initial system prompt, configuration, history and
service remain unchanged. Experiments use private configuration, XDG storage and
owned subprocess groups. This is not an operating-system sandbox: generated shell
commands and plugins run with your user account's access. Experimental system
prompt evolution is enabled because it is part of the upstream method.

Owned process groups are stopped after success, failure, or timeout, before private
storage is removed. Pipe draining is bounded even if a detached process retains a
writer. Processes that deliberately detach into another group are outside this
cleanup boundary.

`--runtime v2` explicitly selects the optional V2 adapter. It is not full upstream
plugin compatibility: V1 factories are rejected, and plugins require a deliberate
V2 port. Use the default `upstream` runtime for the original eight-component API.

## Verification

Run the integration suite from this directory:

```sh
"$HOME/.cache/opencode/harness2/venv/bin/python" -m unittest discover -s tests -v
```

Native protocol fixtures are enabled with `HARNESS2_NATIVE_FIXTURE` (path to the V2
fork executable) and `HARNESS2_V1_COMMAND` (the `command` array from `harness2.json`,
encoded as JSON). The latter also enables the full CLI/core/solver/resume fixture.
They use localhost mock responses, not the production model endpoint. The original
upstream test suite is also retained under the installed Harness² checkout.

The Google Harness² code retains its Apache-2.0 license; see [LICENSE](LICENSE).
The OpenCode fork retains its own license. Deterministic tests and protocol fixtures
do not establish task-quality gains or production cache/TTFT improvements.
