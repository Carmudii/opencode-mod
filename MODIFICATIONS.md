# OpenCode Mod

This fork is based on upstream OpenCode `v2.4.2` (`fc31a485317970bcf6be7b431a9830aaef875731`) and retains its MIT
license. Install and update from the `master` branch of `Carmudii/opencode-mod`. The previous release guide records the
changes and verification specific to the older port. [v2.2.6 guide](https://github.com/Carmudii/opencode-mod/blob/57e63d068765fba7b9b40f1ec21f31244e3b84ca/MODIFICATIONS.md)

## Included changes

- Image attachments retain their serialized history between normal compactions. Textual compaction reuses the
  complete structured history when it fits. Provider limits and compaction can still change cache reuse.
- Anthropic-compatible responses finish at `message_stop`. Explicit AI SDK adapters propagate cancellation while
  waiting for headers and while consuming the response body.
- The web and desktop workspace includes the iOS Simulator inspector. Review comments can carry the selected
  element, its measured frame and an expected change into an ordinary chat message.
- The optional Harness² integration provides a pinned research runtime and a project adapter for the `/harness`
  command. [Harness² requirements and setup](integrations/harness2/README.md#install)

## Requirements

Install Git, **Bun 1.4.4** as pinned by `packageManager`, and **Node.js 24**. Check the versions in the shell used for
the build.

```sh
git --version
bun --version
node --version
```

## Install on macOS Apple Silicon

Clone the fork. For an existing checkout, see [Updating an existing installation](#updating-an-existing-installation).

```sh
git clone --branch master https://github.com/Carmudii/opencode-mod.git "$HOME/Documents/opencode-mod"
cd "$HOME/Documents/opencode-mod"
bun install --frozen-lockfile
bun run build:mod
```

The build compiles the host CLI with the fork’s web UI embedded. Install the resulting executable under the distinct
name `opencode-mod`.

```sh
mkdir -p "$HOME/.local/bin"
install -m 755 packages/cli/dist/cli-darwin-arm64/bin/opencode "$HOME/.local/bin/opencode-mod"
"$HOME/.local/bin/opencode-mod" --version
```

The version comes from the root manifest. For this release, `--version` prints `opencode v2.4.2`.

## Run and activate

From a project directory, start the installed fork using its explicit path. To try it with a separate server tied to
this invocation, use standalone mode.

```sh
"$HOME/.local/bin/opencode-mod" --standalone
```

For the usual shared service, finish ongoing agent work and persistent terminals before activating a replacement.
A service restart closes those terminals.

```sh
"$HOME/.local/bin/opencode-mod" service restart
"$HOME/.local/bin/opencode-mod"
```

## Updating an existing installation

Preserve local edits, then update `master` and rebuild the fork.

```sh
cd "$HOME/Documents/opencode-mod"
git switch master
git pull --ff-only origin master
bun install --frozen-lockfile
bun run build:mod
install -m 755 packages/cli/dist/cli-darwin-arm64/bin/opencode "$HOME/.local/bin/opencode-mod"
```

Follow [Run and activate](#run-and-activate) when you are ready to restart the shared service.

## Building for other platforms

`bun run build:mod` builds the host target and forwards additional arguments to the CLI builder. Its default output
directory is `packages/cli/dist`, with one `cli-<platform>-<arch>/bin` directory for the target. Windows executables
use the `.exe` suffix. [Build wrapper](script/build-mod.ts) · [CLI builder](packages/cli/script/build.ts)

For a desktop package, first build the host fork CLI in the default output directory. From `packages/desktop`, run
`bun run build` and `bun run pack`. The desktop packager uses the matching local CLI from `packages/cli/dist`.
[Desktop packaging and output paths](packages/desktop/README.md#build)

## Web workspace

Open **Settings → General → Auto-background commands** in the web or Desktop dashboard. The switch controls
eligible shell commands and subagents in open session tabs. The default delay is 5 seconds and can be set from
1 to 3,600 seconds. Work that needs a permission or an answer waits for your input. The terminal keeps its own
preferences in `cli.json` under `experimental.auto_background` and `session.auto_background_delay`.

Use the native Review pane for changes to files and inline comments. On a Mac with Xcode and a booted iOS Simulator,
open the iOS Simulator panel to inspect a captured accessibility hierarchy, interact with the device, and add review
notes to the chat composer. Debug simulator builds can opt into the Swift inspector for UIKit view geometry, component
captures and source evidence. [Swift inspector integration](integrations/ios-inspector/README.md)

## HTTP connection diagnostics

To diagnose connection resets, set `fetchVerbose` in the affected provider’s existing options in `opencode.json`.
It defaults to `false`. Replace `my-provider` with the configured provider ID.

```json
{
  "provider": {
    "my-provider": {
      "options": { "fetchVerbose": true }
    }
  }
}
```

Look for `llm.http` in the service log. These entries record the origin, request or response phase, status, elapsed
time, byte counts and allowlisted request IDs. Set the option back to `false` after collecting the trace.

## Configuration and limits

Provider credentials, model routes, personal configuration and conversation data live outside this repository.
The CLI reads the existing OpenCode configuration when it starts.

## Maintaining the fork

Base fork changes on `master`. For upstream updates, fetch the reviewed OpenCode release from
`https://github.com/anomalyco/opencode.git`. Keep compatible dependency patches and the lockfile together when
updating dependencies. Bun applies the committed patches during installation.

## Verification

Run `bun run check` from the repository root for lint and type checks. Run package tests from the package that owns
them. For example, the following checks exercise compaction and simulator selection.

```sh
(cd packages/core && bun run script/test.ts test/session-native-compaction.test.ts)
(cd packages/gui-plugins && bun test src/ios-simulator/matching-element.test.ts)
```
