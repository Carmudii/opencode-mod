# OpenCode Mod

This fork starts at upstream OpenCode `v2.0.25`
(`b44eea9e204024db2b480a136ece29d790d5f593`) and retains its MIT license and
history. The maintained branch is `master`.

## Included changes

- Image attachments retain the existing serialized history between normal
  compactions. The old request-time budget replaced different older images as
  new ones arrived, invalidating the cached prefix.
- Textual compaction reuses the complete structured history when it fits,
  preserving the initial system prompt, model, tools and session affinity.
  Capacity fallback remains available.
- Inline images above a soft 25 MiB threshold trigger automatic textual
  compaction after the primary model consumes new attachments. Remote images
  and fresh tool-result images are included in the unseen-image guard.
- Payload-size errors fail explicitly without a lossy automatic compaction or
  generic retry. Stored images remain available for the next primary request.
- The terminal client can deliver events without a timer batch; reasoning uses
  Markdown, and renderer previews remain stable across asynchronous highlighting.
- Session tabs have a distinct background. Chat, Shell, Write and Patch cards
  share consistent gutters, including narrow layouts.
- Global Settings can enable automatic backgrounding and adjust its delay from
  1 to 3,600 seconds (default 5 seconds). The feature remains opt-in.

The OpenTUI Bun renderer correction is maintained as a normal Bun
`patchedDependencies` entry. Installation applies it from the committed patch
and lockfile; native source changes are already part of this repository.

## Requirements

Install Git, GitHub CLI (`gh`), **Bun 1.4.2** as pinned by `packageManager`, and
**Node.js 24**. Make sure these tools are available on `PATH` in the terminal
used for the build:

```sh
gh --version
bun --version
node --version
```

Use a GitHub account with access to `Carmudii/opencode-mod`. If `gh` is not
authenticated, run `gh auth login` first. Node.js 20 cannot load the upstream
TypeScript lint plugins or run the documentation checks; select Node.js 24 in
your shell before building or running checks.

## Install on macOS Apple Silicon

These instructions build the fork from source. If the checkout already exists,
use [Updating an existing installation](#updating-an-existing-installation)
instead of cloning into the same directory.

```sh
gh repo clone Carmudii/opencode-mod "$HOME/Documents/opencode-mod"
cd "$HOME/Documents/opencode-mod"
```

Install the locked dependencies and build the CLI with its web UI:

```sh
bun install --frozen-lockfile
bun run build:mod
```

After the build succeeds, install the executable under the distinct name
`opencode-mod`:

```sh
mkdir -p "$HOME/.local/bin"
install -m 755 \
  packages/cli/dist/cli-darwin-arm64/bin/opencode \
  "$HOME/.local/bin/opencode-mod"
"$HOME/.local/bin/opencode-mod" --version
```

The committed Bun patch and lockfile apply the OpenTUI correction during
dependency installation. Native changes are already in the source tree, so
building this checkout does not require manually patching an installed cache.

## Run and activate

From the project directory you want to work on, launch the installed fork:

```sh
"$HOME/.local/bin/opencode-mod"
```

To use the shorter `opencode-mod` command, add the following line once to your
shell configuration, such as `~/.zshrc`, and open a new terminal:

```sh
export PATH="$HOME/.local/bin:$PATH"
```

An existing `opencode` alias or custom launcher continues to select its own
executable. Use the installed path above when you want to run this fork directly.

The fork shares the default OpenCode service and configuration. A running service
continues using its existing core, even if a newly built client reports the same
version. After active model work and background commands finish, activate a
replacement with:

```sh
"$HOME/.local/bin/opencode-mod" service restart
"$HOME/.local/bin/opencode-mod"
```

Explicit service restart closes persistent terminals. Preserving ongoing shells
requires native terminal handoff; wait for them to finish before using the restart
command above. Reopening only the TUI does not replace the service.

## Updating an existing installation

Preserve any local edits before updating. From the existing checkout, update
`master` and rebuild:

```sh
cd "$HOME/Documents/opencode-mod"
git switch master
git pull --ff-only origin master
bun install --frozen-lockfile
bun run build:mod
```

`--ff-only` stops if local and remote history have diverged; resolve that state
before continuing. After a successful build, replace the installed executable:

```sh
install -m 755 \
  packages/cli/dist/cli-darwin-arm64/bin/opencode \
  "$HOME/.local/bin/opencode-mod"
```

Follow [Run and activate](#run-and-activate) to restart the service when ongoing
work has finished. Pulling source or rebuilding alone does not activate a new
core in the running service.

## Building for other platforms

From this checkout, `bun install --frozen-lockfile` followed by `bun run build:mod`
builds for the current platform. The executable is written under
`packages/cli/dist/cli-<platform>-<arch>/bin/opencode`.
Use the matching output when installing on another architecture; the installation
commands above target macOS Apple Silicon.

The build command preserves the pinned OpenCode version and forwards additional
arguments to the native CLI builder. It does not depend on a personal OpenCode
source cache, runtime registration or configuration directory. See
[`script/build-mod.ts`](script/build-mod.ts) and the
[`CLI builder`](packages/cli/script/build.ts) for supported build arguments.

## Configuration and limits

Provider credentials, passwords, conversation databases, memory and personal
configuration remain outside this repository. Existing supported OpenCode
configuration continues to select models and providers. Global `AGENTS.md`
instructions are also separate from the repository's contributor instructions.

The optional character-streaming proxy, custom launcher, Loop plugin and Apple
Terminal background synchronizer are separate global customizations. They are
not required to build the native fork and are not bundled here. Keep a separate
private backup of the settings, credentials and session data you need when
moving machines; cloning this repository does not recreate that personal setup.

The cache fix removes a verified client-side history mutation. Actual compaction,
cache eviction, server/model changes and capacity fallback can still cause a
cache miss. Existing sessions may need one warm-up or compaction when previously
omitted images are restored. Provider image/payload limits still apply.

## Maintaining the fork

Make future changes in this source tree, commit them to `master`, and rebuild.
Keep the dependency patch and `bun.lock` together when updating OpenTUI.

For upstream updates, configure `upstream` to
`https://github.com/anomalyco/opencode.git`, fetch the desired release, and merge
that reviewed release into `master`. Resolve conflicts and rerun affected tests
before building. This replaces repeated edits to an installed source cache;
upstream API changes still need review.

## Verification

Run the repository check with `bun run check`. Run package tests from their
package directories; the repository intentionally rejects tests from its root.

The image-prefix work was verified with nine offline historical serialization
snapshots, focused core/installer tests, TypeScript checks, and a complete
compiled-runtime fixture. The fixture checks stable primary/compaction prefixes,
unchanged system/tools, newest-image delivery, continuation after compaction,
explicit payload rejection with images retained on retry, and terminal handoff.
It uses a local mock provider; it does not measure production vLLM cache hit rate
or TTFT.

A fresh macOS Apple Silicon checkout passed frozen dependency installation,
`bun run check`, `bun run build:mod`, and the compiled-runtime fixture using
Bun 1.4.2 and Node.js 24.15.0. The focused suites passed all 294 core tests,
250 TUI tests, and 8 client connection tests.

The retry fixtures now model the full-history fallback before smaller requests
and verify preserved history and images after failure. TUI fixtures use typed
store updates and distinguish the active-session endpoint from session IDs.
The full monorepo unit-test suite has not been run; upstream nonfatal lint and
build warnings remain.
