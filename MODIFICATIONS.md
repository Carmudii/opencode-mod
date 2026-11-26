# OpenCode Mod

This fork is based on upstream OpenCode `v2.2.6`
(`dc2ffcf8bf26f9e669b6aa22b95f50e12be15e06`), retaining its MIT license and
history. Install and update from the `master` branch to get the native
bug fixes and terminal customizations described below.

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
- Anthropic-compatible responses finish at `message_stop`, releasing the HTTP
  body after final tool, reasoning and usage processing. A later socket closure
  cannot turn a completed response into a retry.
- Explicit AI SDK adapters propagate cancellation throughout the request,
  including while waiting for headers and while consuming the response body.
- The terminal client can deliver events without a timer batch; reasoning uses
  Markdown. Rendered inline text and styles use the same parsed representation
  before and after asynchronous highlighting, preventing completed prefixes from
  flickering as new characters arrive. Code fences retain language highlighting.
- Web and terminal clients parse the received Markdown before revealing its
  visible characters, preserving formatting throughout the animation. Adjacent
  response parts share a reveal queue. The web follows the observed stream rate
  with a short display buffer and a frame budget that preserves whole graphemes;
  the terminal advances one grapheme per rendered frame. While viewing a response,
  completion drains the remaining text at the same cadence. Returning to a hidden browser
  tab or another chat shows text received while away immediately, without
  replaying its animation. Existing history appears immediately. The terminal
  behavior also works with `--standalone`, without a character-splitting HTTP proxy.
- Terminal reveal reuses unchanged text and table cells between frames, avoiding
  repeated buffer allocation while preserving source, theme and link updates.
- Swift highlighting uses an immutable query matching its 0.7.1 grammar,
  preventing failed parser reloads from repeatedly allocating worker memory.
- Session tabs have a distinct background. Chat, Shell, Write and Patch cards
  share consistent gutters, including narrow layouts.
- Terminal Settings retain automatic backgrounding with an adjustable delay
  from 1 to 3,600 seconds (default 5 seconds). The added web Activity settings
  and scheduler are no longer registered with the restored upstream interface.
- The web workspace uses the upstream 2.2.6 dashboard, session tabs, headers and
  composer. The former ChatGPT-style shell and its composer CSS overrides are
  removed. Native appearance settings control the tab layout and sidebar.
- Returning to a backgrounded web tab remeasures visible message rows before
  painting, preserving the reading position or end-follow behavior. Reconnecting
  revalidates the loaded history window instead of replacing it with only the
  newest page; deleted messages stay deleted, and a failed refresh keeps the
  previous window available.
- Timeline row components retain their own identity during replacement, preventing
  a finishing Thinking row from reading its successor before it is unmounted.
- The web uses the official Review layout, inline comments and split/unified
  modes. Added Git workspace, Activity, Temporary and saved-chat controls are
  removed from the interface; the existing history and privacy storage remain intact.
- Review keeps comment inputs mounted through asynchronous highlighting and
  same-file diff refreshes, preserving focus, caret and unsent comments. A refresh
  does not move focus back if the user has selected the chat composer.
- Review expands initialized Git submodules into their changed files, including
  nested modules and untracked files. Comparisons use the parent-recorded commits;
  unavailable modules retain their gitlink summary.
- Untracked Git folders show their loading state during the first listing,
  with loaded entries retained when folders are closed and opened again.
  Expansion reuses the current project's VCS service with a scoped folder query,
  avoiding another Location/plugin startup for each directory. A repository whose
  provider is not ready returns a retryable error rather than a cached empty list.
  Repeated root listings reuse Git's untracked cache in a private index copy,
  refreshed when the real index changes and removed with the location. The cache
  does not write to the project's index; the first scan still warms the cache.
- Optional [Harness² integration](integrations/harness2/README.md) runs the pinned
  Google Research algorithm and original plugin runtime in private experiments,
  with a local-project adapter and `/harness` command for the V2 terminal.

The OpenTUI Bun renderer correction is maintained as a normal Bun
`patchedDependencies` entry. Installation applies it from the committed patch
and lockfile; native source changes are already part of this repository.

The 2.2.6 sync adopts upstream whole-conversation compaction, measured prompt
sizing, provider activation, Markdown block updates and native persistent-terminal
support. The superseded provider waits, terminal protocol wrappers and four
OpenTUI table-refresh patch sections were removed. The remaining OpenTUI patch
targets 0.8.1; the diff hover and annotation-host corrections target Pierre 1.6.1.

Character reveal follows each client's frame scheduler and waits for Markdown or
syntax highlighting to paint before advancing. It reveals formatted text instead
of repeatedly parsing artificially truncated Markdown. The terminal's display
projection retains the complete styled chunks; advancing the visible prefix does
not restart syntax highlighting. It preserves Unicode graphemes,
including emoji split across incoming chunks. Browser reduced-motion preferences
and the terminal's `animations: false` setting bypass the animation. A producer
faster than the display can leave text waiting to be shown. The web adapts its
character budget to the received text rate and backlog instead of imposing a
one-character-per-frame speed limit. A delayed frame cannot spend the full paused
interval at once, and completion does not flush the remaining queue into one burst.
When a live reasoning row becomes a completed message, its pending reveal moves
with it so the visible prefix continues from the same position.
The web client discards the remaining animation when its document or chat becomes
hidden, establishes the latest formatted text as history on return, and animates
subsequent live text normally. This is presentation timing, not a change to model
requests, prompts, stored history or token delivery.

In rendered terminal Markdown, click a link label or HTTP(S) URL to open the
default browser; dragging still selects text. This also works in Thinking and
tables, without requiring native terminal hyperlink support when mouse input is
enabled. Reference links use document-wide definitions, including definitions
received later in a stream; their destination updates without changing the
original message. Task lists retain their checked state, and nested blockquotes
retain their structure and inline formatting. Source mode keeps the Markdown
spelling available.

Upstream 2.1.2 includes the [native fetch idle-timeout correction](https://github.com/anomalyco/opencode/pull/55007)
and [shared retry policy for buffered generation](https://github.com/anomalyco/opencode/pull/56497).
These improve transport handling but do not establish the cause of a particular
`ECONNRESET`. The investigated resets included HTTP 200 responses with partial
output; attributing those disconnects still requires matching gateway/provider logs.

## HTTP connection diagnostics

Enable `fetchVerbose` in a provider's options in `opencode.json` when diagnosing
connection resets. It defaults to off and applies only to that provider:

```json
{
  "provider": {
    "localvllm": {
      "options": { "fetchVerbose": true }
    }
  }
}
```

Merge the option into the existing provider configuration. Set it to `false`
after collecting the incident. Entries tagged `message=llm.http` are written to
OpenCode's normal bounded log (`~/.local/share/opencode/log/opencode.log` on the
default Unix installation). Each exchange has a diagnostic ID, session/model,
origin, request/response phase, status, timing, consumed byte/chunk counts, and
available allowlisted provider request IDs. First-byte time measures response
bytes, not the first generated token. An early reader release is distinct from
HTTP EOF and a failed stream.

This is sanitized transport tracing, not Bun's raw `fetch(url, { verbose: true })`
output: Bun writes directly to stderr, which the managed service drains, and
can include cookies, API-key headers and URL secrets. Tracing omits request and
response contents, credentials, raw errors and URL paths/queries. It observes
the existing HTTP stream without adding requests or changing prompts, history,
provider timeouts or retry behavior. It covers native HTTP and explicit AI SDK
HTTP requests, including compaction; WebSocket frames are outside its scope.
HTTP 200 followed by `phase=read`/`ECONNRESET` locates the failure while reading
the response, but cannot by itself identify the server, proxy or network that
closed the connection.

## Web workspace

The web interface follows upstream OpenCode 2.2.6: Home, native session tabs,
headers, composer, Review, file viewers and Terminal. Appearance settings choose
its tab layout and sidebar. This remains a fork carrying bug fixes, rather than
an unmodified official binary. The custom Git workspace and Activity panels,
GitHub-style Review cards, Review Code/Preview switch and extra titlebar controls
are no longer registered. Their stored data is not deleted.

Use Home to open projects, search sessions and start new sessions. The native
session context menu handles deletion; successful deletions disappear immediately
while failed requests preserve the session. Native tabs retain unsent drafts and
close through their regular controls. Existing history and model-request/cache
preservation fixes are unchanged by this UI restoration.

Review retains inline comments, range selection, copying, file navigation and
split/unified modes. A diff refresh preserves the mounted comment editor and its
caret, including while asynchronous syntax highlighting finishes. Refreshing a
large file keeps its previous diff visible until the new patch arrives; failures
remain visible and retryable. This does not force focus away from another input.

Large change sets retain their file list when the combined patch reaches its
size limit. Selecting an omitted file requests its patch separately. Folder
expansion uses the root VCS service and shows loading feedback instead of an
apparently empty folder. Git's private untracked cache never writes the real index.

Initialized submodules expand into changed files in the normal Review tree,
including nested modules and new files. Working/branch/committed comparisons use
the gitlink commits recorded by the parent repository. Uninitialized, unavailable
or deleted modules retain their ordinary gitlink summary; Review does not clone
or initialize them automatically. File requests stay relative to the parent
workspace, and browsing does not stage or commit changes.

Use the native file viewer for supported image, video, audio and document previews,
and the native Terminal panel for interactive commands. Git mutations remain
available through ordinary terminal commands.

## Requirements

Install Git, GitHub CLI (`gh`), **Bun 1.4.4** as pinned by `packageManager`, and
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
When using native character reveal, disable the older proxy in its
`smooth-stream.json` (`enabled: false`) to avoid applying a second pacing layer.
This setting controls that optional proxy, not the native animation.

The cache fix removes a verified client-side history mutation. Actual compaction,
cache eviction, server/model changes and capacity fallback can still cause a
cache miss. Existing sessions may need one warm-up or compaction when previously
omitted images are restored. Provider image/payload limits still apply.

## Maintaining the fork

Make future changes in this source tree, commit them to `master`, and rebuild.
Keep the dependency patches and `bun.lock` together when updating OpenTUI or Pierre.

For upstream updates, configure `upstream` to
`https://github.com/anomalyco/opencode.git`, fetch the desired release, and merge
that reviewed release into `master`. Resolve conflicts and rerun affected tests
before building. This replaces repeated edits to an installed source cache;
upstream API changes still need review.

## Verification

Run the repository check with `bun run check`. Run package tests from their
package directories; the repository intentionally rejects tests from its root.

The November 23 UI restoration passed the 32-task repository check, official
TypeScript checks, 50 native VCS tests, seven HTTP cases (one unrelated skip),
18 comment component cases and 20 repeated Review focus cases. Thirty-four
production-browser workflow cases passed, including native deletion, draft
persistence, folder selection and submodule refresh. The additional desktop
storage case passed with its dedicated test-fixture build; those fixture pages
are intentionally absent from the production artifact. The wider browser run also exposed
macOS-only shortcut assumptions and a 0.031-pixel diagram-fit assertion; these
are not claimed as fixed by this change.

The compiled runtime checks verified authentication, embedded web assets,
submodule folder/exact-file reads and freshness, unchanged parent/child indexes,
and the saved Review attachment fallback without executing a model. The
annotation patch also applied in a fresh isolated dependency install. These
checks do not establish zero bugs on every platform or measure production cache
hit rate. Installation keeps a rollback binary and activation waits for active
sessions and ordinary shell commands to finish.

The original 2.2.6 sync (before the later UI restoration) passed the 32-task repository check, official app/session-UI and
E2E TypeScript checks, five production-component browser pacing cases, 32 focused
web workflow cases and 32 Review browser cases on macOS Apple Silicon. The web
workflow cases cover Temporary startup, cancellation, failure recovery, isolation,
mobile layout, retained sidebar focus, drafts, session deletion and folder creation.
The Unicode reveal, native TUI renderer, backend transport/compaction, terminal,
Git and Temporary suites also passed. All 85 Harness2 integration cases passed
against the compiled V2 runtime and pinned V1 runtime with localhost fixtures;
52 Loop plugin checks passed against the host's Effect 4.1.0 runtime.

The complete CLI/web build passed. Isolated compiled-runtime checks verified
password protection, API access, embedded JavaScript/CSS delivery, and standalone
TUI startup and clean exit. Installation replaces the binary atomically and keeps
existing processes running; the updated interface is used by subsequent launches.

These checks do not measure production vLLM cache hit rate or TTFT, physical
screen frame rate, Windows behavior or live remote Git authentication. Two
upstream large-folder VCS fixtures reached their 30-second timeout; their limits
were not changed. The full monorepo unit-test suite was not run.

The image-prefix work was verified with nine offline historical serialization
snapshots, focused core/installer tests, TypeScript checks, and a complete
compiled-runtime fixture. The fixture checks stable primary/compaction prefixes,
unchanged system/tools, newest-image delivery, continuation after compaction,
explicit payload rejection with images retained on retry, and terminal handoff.
It uses a local mock provider; it does not measure production vLLM cache hit rate
or TTFT.

For the previously published 2.0.25 image-prefix release, a fresh macOS Apple
Silicon checkout passed frozen dependency installation,
`bun run check`, `bun run build:mod`, and the compiled-runtime fixture using
Bun 1.4.2 and Node.js 24.15.0. The focused suites passed all 294 core tests,
250 TUI tests, and 8 client connection tests.

The retry fixtures now model the full-history fallback before smaller requests
and verify preserved history and images after failure. TUI fixtures use typed
store updates and distinguish the active-session endpoint from session IDs.
The full monorepo unit-test suite has not been run; upstream nonfatal lint and
build warnings remain.

Markdown streaming regressions exercise the production text component and native
renderer with successful, failed and stale highlighting replies. They compare
text and styles before and after suffix updates, verify completed formatting and
source-mode toggles, and retain syntax highlighting inside code fences.

The 2.1.2 candidate passed the 34-task repository check, strict changed-file lint,
frozen dependency installation, and the complete CLI/web build on macOS Apple
Silicon. Its focused checks include 316 core/transport/hook cases, 20 Git backend
cases, 14 temporary-backend cases, and 16 integrated production-browser cases
for Temporary, Git workspace and Activity. The original TUI card/background and
Markdown prefix regressions also pass against the updated renderer.
The web-shell HTTP regression covers temporary API routing, authentication,
non-GET requests and lease revocation. Activation checks also opened Temporary,
Git workspace and Activity against the installed server, verified private draft
isolation, and opened/exited the installed TUI through the streaming launcher.
All 85 Harness2 integration tests passed with the new compiled 2.1.2 executable
and pinned V1 runtime against localhost providers, including JSONC configuration
support in the runner and installer; no production inference was used.

That 2.1.2 verification recorded three baseline review-keeper failures, two
session-entry benchmark assertions that rejected worktree-refresh POSTs, and nine
E2E type errors. A single cold-entry sample changed from 254.7/275.6 ms
(first correct/stable) to 316.5/330.5 ms; this is not a statistically meaningful
performance comparison. These checks do not measure production model TTFT,
physical terminal frame rate, or remote SSH/HTTPS Git authentication.
