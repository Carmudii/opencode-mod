---
description: Run Google Harness2 adaptation on isolated copies of the current project
---
<!-- Managed by opencode-mod Harness2. The upstream algorithm runs in the installed runner. -->

Use `@LAUNCHER@` for the following Harness2 request:

$ARGUMENTS

First read the runner's `--help` and `run --help` to check supported arguments. Use `doctor` if runtime compatibility has not been checked. With no task, show concise usage and do not start inference. `demo` is the upstream offline demonstration.

For a project task, save the user's instruction verbatim to a temporary prompt file, then invoke the runner with `run --project <current-project> --prompt-file <file> --output <new-directory-outside-project>`. Pass paths as individually quoted arguments. Do not interpolate task text into shell commands. Respect explicit model, mode, budget and output options; otherwise use the runner defaults. Reuse an output directory only for resuming the exact same task and settings.

Run the real runner and track it to completion (or report its still-running job identifier). Do not simulate Harness2 in this chat. Read `report.json`, the selected run workspace, checks, and retained library before reporting the outcome. The source project is preserved; review selected changes before applying them within the user's authorized scope. Do not claim that a completed sweep proves the selected code is correct or faster.

The runner preserves the pinned upstream recursion, proposal budgets, selection and reflection. Prompt evolution and c1..c8 changes happen only in private experimental sessions. Never install an experimental harness into global instructions or alter the main system prompt/configuration/service to run this command.
