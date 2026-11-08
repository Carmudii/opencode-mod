# OpenCode Mod

This fork is based on upstream OpenCode `v2.2.6`
(`dc2ffcf8bf26f9e669b6aa22b95f50e12be15e06`), retaining its MIT license and
history. Install and update from the `master` branch to get the native
customizations and web workspace described below.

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
- Web and terminal clients reveal new text one grapheme per rendered frame,
  independently of incoming token chunks. Completion drains the remaining text
  at the same cadence; resuming a paused frame does not dump a catch-up batch.
  Existing history appears immediately. The terminal behavior also works with
  `--standalone`, without a character-splitting HTTP proxy.
- Session tabs have a distinct background. Chat, Shell, Write and Patch cards
  share consistent gutters, including narrow layouts.
- Global Settings can enable automatic backgrounding and adjust its delay from
  1 to 3,600 seconds (default 5 seconds). The web defaults to enabled; each client
  retains its own global preference, and the terminal's existing setting is preserved.
- The web workspace uses a full-height chat sidebar, a compact header and a
  centered, rounded composer. Conversations and drafts are reached from the
  sidebar; the browser no longer shows the desktop session-tab strip.
  Sidebar and drawer transitions adapt to the viewport and reduced-motion
  preferences. The native desktop keeps its existing tab layout.
- The web titlebar offers Temporary with isolated server history and browser
  drafts in memory. Its namespace ends on close, reload or expiry.
  Initial model preferences and catalogs finish loading before the private draft
  mounts. Cancelling startup cannot create a late draft, and editor autofocus
  respects an active search in the ordinary sidebar.
- Review retains its selection, inline comments and split/unified modes, with
  GitHub-style file headers and borders. An additional Git workspace handles
  local and remote operations without replacing the existing review flow.
- Activity shows nested agents, foreground/background shells and persistent CLI
  terminals. Terminals open as observers until the user explicitly takes control.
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
targets 0.8.1; the diff hover correction targets Pierre 1.6.1.

Character reveal follows each client's frame scheduler and waits for Markdown or
syntax highlighting to paint before advancing. It preserves Unicode graphemes,
including emoji split across incoming chunks. Browser reduced-motion preferences
and the terminal's `animations: false` setting bypass the animation. A producer
faster than the display can leave text waiting to be shown; completion does not
flush that queue into one sudden burst. This is presentation timing, not a change
to model requests, prompts, stored history or token delivery.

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

Use the sidebar to open projects, search history, return to drafts, and start
a new chat. On wide screens it collapses to an icon rail; on narrow screens it
opens as a drawer. Switching conversations and toggling the sidebar retain the
current document and draft state. Review, Git workspace, Activity and terminal
panels remain available within the conversation.

Use the trash button beside a session to delete it after confirmation. A successful
deletion removes it from the sidebar immediately, including while the session list
refreshes. Failed deletions leave the session available to retry.
In **Open project**, use **New folder** to create a folder inside the directory
currently being browsed, then select it without reopening the picker. Existing
files and folders are not overwritten.

Use **Drafts and recent chats** to resume an unsent draft. Empty, untouched chats
are omitted; drafts with text, attachments or comments remain available. Its trash
action deletes that draft and its saved input; deleting another draft keeps the
current conversation in place. The menu stays open for deleting additional drafts.
A session has one editable title with its existing context menu and details.
Model and reasoning controls adapt to the chat pane width, including when Review is open.

Start a **New chat**, then click the dashed speech-bubble **Temporary** icon in the web titlebar. It opens
in the current document without an iframe or page reload, retaining the ordinary sidebar's
projects, history, search and scroll position alongside the private conversation. It keeps the
selected project/workspace, model and reasoning level, with separate chat history, tabs
and drafts. The active icon includes a checkmark; the welcome area shows **Temporary chat**
and its history notice while the composer keeps its position. The current screen stays
visible while its private scope starts.
Click **Temporary** again before sending, or choose
**End temporary chat** in an active temporary conversation, to discard it and
return to the untouched regular draft. Existing regular conversations have no
Temporary control and cannot be converted. The current view stays visible until the private
composer, model controls and required agent/project/workspace data are ready. Toggling
does not navigate, reload the document or replay the composer's page-entry animation.
Provider and agent endpoints wait for plugin activation, like the model endpoint, so
a cold private scope cannot report an empty catalog while its plugins are still starting.
Reloading also ends Temporary.
Use **New session** and **Temporary conversations** in the header to start or return to
another draft or conversation in the same private scope; these entries stay out of regular history.
The sidebar continues to browse ordinary projects and chats. Opening an ordinary chat,
draft, Settings or project dialog ends Temporary and opens the requested destination.
Turning Temporary off returns immediately while the server releases its resources. The
normal draft and attachments remain mounted and are restored. Automatic error
telemetry stays disabled for the rest of a document that hosted Temporary, so
late private errors cannot be reported after it closes.
If the browser disappears without sending its close request, the server expires
the namespace after 30 minutes without a heartbeat.

Temporary mode is not a filesystem sandbox or a provider privacy setting. Tools
still change project files and can contact external services. Tool artifacts use
a private temporary directory removed when the namespace ends; a forcibly killed
server can leave those artifacts. History and draft content are not written to
the normal session database, localStorage or IndexedDB. Appearance changes can
affect the normal browser UI; theme preferences use shared browser storage.

Saved API-key and external credentials remain available. Saved OAuth accounts
are excluded from temporary windows because their rotating refresh tokens must
remain owned by the normal server. Use a normal session for OAuth-only providers.

Open **Git workspace** from Review for index/worktree status, stage/unstage,
commit, branch creation/switching, remote management, fetch, fast-forward pull,
push, commit history/diffs, and stash creation/listing/applying. Commits use the current index.
Pull requires a clean worktree; rejected operations show the error and refresh
status. Conflict files remain available for editing and staging. Existing Git
credential helpers handle remote authentication; the UI does not collect a
second copy of credentials. GitHub PRs, issues and hosted review are outside this
feature's scope.

Stash Apply preserves the saved stash. Automatic Pop/Drop are unavailable: Git's
deletion command identifies a mutable reflog position, so a concurrent terminal
operation could shift that position and remove a different stash. The backend
rejects those requests without applying or deleting anything. Use the terminal
to remove a stash after checking its current position.

In the desktop Review diff, click **+** to comment on one line, or drag **+** to
another line to comment on a range. Selecting code remains ordinary text
selection for copying; it does not open a comment. Unified and split views keep
their existing review actions.

Large Git change sets retain the file list when the combined patch reaches its
size limit. Selecting an omitted file loads that file separately, so a large
neighbor cannot leave a small diff blank. The header stays visible while loading;
if the file still cannot be loaded, **Retry** requests it again.

Use **Code / Preview** in Review to switch between the diff and a file's rendered
contents. Preview uses the current workspace file and the existing file viewers
for supported images, video, audio and document formats. It is not a historical
commit snapshot; unsupported or unavailable content shows an explicit fallback.
In **Git workspace > Changes**, the **Preview** button beside each available file
opens the same viewer. **Code** returns to its diff, and **Back to changes** returns
to the file list.

Open the **Activity** side-panel tab to inspect agents, shells and terminals.
The command palette's **Open Activity** command also opens it when the panel is
closed; narrow layouts keep it under **More...**. Viewing a terminal
does not send keyboard input or resize the existing CLI terminal. **Take control**
enables input and resize; **Return to observing** releases control. The web's
Auto-background settings allow enabling the feature and choosing a 1–3600 second
delay. Shell output is bounded to recent output for large jobs.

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

The 2.2.6 sync passed the 32-task repository check, official app/session-UI and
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
