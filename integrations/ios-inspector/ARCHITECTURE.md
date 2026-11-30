# Decision record — iOS Simulator visual review

## Context

The inspector runs on the macOS host serving an OpenCode session. Its
authenticated snapshot endpoint pairs a PNG from simctl with either a quick
accessibility tree from idb or a full XCTest hierarchy from Maestro. Inspect requests
the full hierarchy on entry and displays the measured rows together. If that capture
fails, the user can retry it or request an accessibility snapshot. Live mode tracks
accessibility changes independently. Overlay positions use
logical screen points normalized by the captured screen size. An accessibility
node can describe several views or omit them altogether. Its tree position
identifies an observation within one capture.

## Decisions

Keep the simulator as a built-in side panel in packages/gui-plugins. The session
and its composer are already available through the GUI extension API in
packages/plugin. The application shell in packages/app hosts that panel in the
browser and Electron desktop. Use packages/ui for interaction primitives and
the existing file viewer and session-ui review rendering for source context.
The desktop process does not need host command execution in the renderer.

Run host operations alongside the workspace on the serving Mac. packages/core
owns simulator tools and their permission checks. packages/server exposes the
operations through packages/protocol with data shapes in packages/schema.
Generate the existing client bindings. Consumers of packages/sdk continue to
use normal OpenCode sessions. The separately packaged extensions in
packages/plugins need no provider-specific inspection implementation.

Use an optional development-only Swift component for information owned by the
running app. A versioned export in the selected simulator app container can be
read without a listening socket in the target. Treat all contents as untrusted
data. Resolve source references against the authorized workspace, including
symlink resolution. Bind observations to device, app and build. Require matching
source evidence before allowing a recorded location to guide an edit.

Use explicit call-site registration for exact mappings. Swift source literals
must be evaluated at the caller. DWARF and SourceKit can identify symbols and
definitions but do not establish which call created a particular live view.
An identifier search is a candidate until supported by independent evidence.
Treat SwiftUI modifiers as declarations in their own right. Missing UIKit or
SwiftUI metadata stays unavailable.

Use the current session for correction. Pending annotations require user
submission. A successful build is one observation; a geometry correction
requires a new runtime measurement for the same target and comparable screen
state. Keep user approval separate from machine verification.

## Validation boundary

A Chromium test with a simulated server can verify menu interactions and draft
contents. An authenticated request against a booted simulator can verify
runtime metadata and coordinates. Exact source navigation and correction require
a real app with registered call sites, a workspace revision check, rebuild and
a second capture.

## How to use the panel

1. Open a session for the iOS repository and expand **Toggle review**. Select **iOS Simulator** in the panel chooser. The same panel runs in the browser and Electron.
2. Select a running device in the toolbar, or use **Tools → Project and build** to select a project and scheme, build a Debug application, and launch it.
3. **Inspect** opens with the hierarchy on the left, the simulator in the middle and properties on the right. Both side panels scroll independently. On a narrow panel, **Hierarchy** and **Properties** open over the viewport. Captured hierarchies show all nodes by default. Choose **Show focused hierarchy** to fold anonymous containers and group repeated accessibility identifiers. Expand a group to select a specific instance. The filter searches the complete capture in either view. In **Interact**, click or drag on the simulator screen. Click a text field in the simulated app to type or paste directly from your keyboard. Click the chat composer to type there again.
4. Right-click an element or press Shift+F10, write a comment, and press Enter to attach it to the current chat draft. Add more comments on other elements, properties or constraints, then use the ordinary chat **Send**. The code review shortcut (⌘+Enter on macOS, Ctrl+Enter elsewhere) sends just the current comment immediately. Before sending, select a draft card to edit it or remove it from chat. The inspector clears its pending markers when the comments leave the composer.
5. Expand the app selector in **Properties** for SDK inspection of an instrumented Debug build. Request a fresh capture for runtime properties and constraints. Verified source links open the declaration in the existing file viewer. Expand **Review evidence** on the selected element to view sent observations, compare captures, or verify a measured criterion. The agent receives readable comments, measurements and any source ranges included by the reviewer.

The first capture requests the full XCTest hierarchy. Scroll, filter, or press End in the tree to reach later rows in that capture. If the request fails, choose **Retry full hierarchy** or **Use accessibility snapshot**. After an accessibility snapshot, **Load full hierarchy** requests the layout elements measured by XCTest.

Advanced inspection requires the optional Debug-only SDK in the target. The build, install, removal and opt-in capture instructions are in the [SDK guide](README.md).

### Watching the running app

**Interact** follows the running simulator and forwards input. In **Inspect**, choose **Live** to follow the screen and accessibility hierarchy as the app changes. With the native companion available, the hierarchy updates independently of the video. Select a live row to see its current attributes and bounds. The panel marks the previous reading while it reconnects. Choose **Capture** to pair a screenshot with a hierarchy for a review comment. The selection carries over when the new capture confirms its identity, and the comment retains that capture’s measurements.

On a supported host, a visible panel waits for the next changed video frame. An idle response carries a cursor without image data. Hiding the tab cancels its pending read. The fallback periodically samples the screen. Frame delivery follows the running application, including its next build or relaunch. Video frames stay in the panel.

With native pointer support, a press, its changing coordinates and the release are delivered during the gesture. The host checks the calibrated device geometry and expires interrupted contacts. Hosts with discrete input automation deliver completed gestures through the existing action endpoint.

### Exploring the captured view stack

Choose **Inspect → 3D**. Drag to orbit, Shift-drag to pan, and adjust **Layer spacing** to expose an overlapping view. The depth sliders isolate part of the tree. Double-click a view to focus its subtree. Select a view in either the tree or the canvas to inspect it. Right-click the layer or use **Add review comment** in Properties to place one comment in the ordinary chat draft. The camera and the spacing affect only the inspection display. [Apple View Debugger](https://developer.apple.com/documentation/xcode/diagnosing-issues-in-the-appearance-of-your-running-app)

With an accessibility snapshot, **Contents** shows the original screenshot when the entire stack is aligned. As the planes separate, visible screenshot pixels travel with their measured elements. Where bounds overlap, the frontmost rectangle in the captured order gets those pixels. **Contents and wireframe** adds outlines, including for fully covered elements. **Wireframe** shows just the outlines.

To inspect the app’s UIKit view tree, enter your foreground Debug app’s bundle ID and enable view hierarchy capture in the development SDK. The SDK captures one view tree and transfers large captures in verified pages. Hidden views, occluded siblings and views with no projected screen corners retain their native parent and path in the navigator. Select one to inspect its local bounds and identity. The canvas uses measured screen corners for picking, with isolated content where available and wireframes for GPU surfaces or views beyond the texture budget. The SDK guide describes capture limits and setup. [Development SDK](README.md)

A native layer comment carries its instance, parent, path, build, runtime session and measured geometry. The native source tool checks those identities on a fresh capture before reporting a declaration. A relaunched or replaced view requires a new selection. Accessibility-only comments carry the observed accessibility path when present.

## Sources and confidence

| Evidence | Scope |
| --- | --- |
| Accessibility and framebuffer | A screen capture and observable accessibility attributes. Tree paths describe one snapshot. Frames use iOS points while image exports identify their pixel size. |
| Explicit runtime site with installed build manifest | A registration at a creation, usage, property, modifier or constraint site. The host checks its runtime instance, build ID, declaration content and file digest in the session workspace. |
| Relocated declaration | An unchanged declaration block found at a unique current location. Review retains its original range, hash and build revision when supplied. Repeated identical blocks and edits inside the declaration require reinspection. |
| Source search | Literal identifier declarations and constraints in Swift, Objective-C or Interface Builder can be suggested as candidates. An identifier may have several legitimate usages. |
| Swift compiler syntax | A parse-only invocation over already-read source can supply enclosing type, function, declared variable and a syntax fingerprint. Stored source ranges use one-based lines and UTF-16 columns. Syntax metadata supplements the recorded runtime site. |
| Instrumented SwiftUI layout | A registered modifier refers to its own call site. The SDK's supported wrappers report applied configuration separately from measured marker geometry. A SwiftUI marker has no UIKit constraint ownership unless the application supplies that relationship. |

SwiftSyntax, the compiler parse tree and SourceKit-LSP describe source structure. An Xcode index store or IndexStoreDB tracks indexed declarations and references, which can predate working-tree edits. DWARF and LLDB can identify symbols on a captured stack. None of those observations alone identifies the specific allocation of a selected reusable instance. The implementation combines explicit call-site registrations with build-time packing of annotated compiler inputs. It uses a bounded parse cache keyed by source contents and avoids silently rewriting application sources or attaching a debugger to a running process. Apple documents runtime view hierarchy debugging separately. [Xcode view debugging](https://developer.apple.com/documentation/xcode/diagnosing-issues-in-the-appearance-of-your-running-app)

## Runtime, persistence and verification

The server issues a single-use refresh request in the selected application's simulator container. The SDK runs it on the main actor and responds with its runtime session and build. Source mappings resolve under the selected local workspace. Installed build evidence and the mutable app export have distinct roles. Native screenshots use a separate opt-in request to the identified foreground application and capture the selected component. Uploaded pictures retain their attachment time. A native capture also records its capture time, runtime session and build.

The panel keeps its last image during a refresh and pauses requests while hidden. Quick inspection and full inspection use separate trees. A unique accessibility identifier can follow the same element between them. A numeric path only identifies a position within the originating kind of tree.

On the serving Mac, the optional idb companion and its matching Python client accelerate input over a private per-device Unix socket. The tested Apple Silicon pair comes from the same v1.7.8 release. Extract the companion archive with its adjacent resources under `~/.local/share/opencode/ios-simulator/idb/` and install the matching wheel in a Python 3.12 virtual environment named `venv` inside that directory. The host also accepts an explicit pair of executable paths in `OPENCODE_IOS_IDB` and `OPENCODE_IOS_IDB_COMPANION`. An unavailable idb connection or an empty quick tree falls back to the installed automation tools. [Meta idb release](https://github.com/meta/idb/releases/tag/v1.7.8)

On the test Mac with iOS 18.6, seven warm tap requests to the authenticated API took 91–94 ms. The first tap opened the native connection and took 2.36 seconds. On the same app, a quick inspection with a PNG took a median of 1.21 seconds for five accessibility nodes. A full inspection took 21.95 seconds and returned 18 nodes. These timings measure API completion. Screen presentation has its own capture, transport and browser decode costs.

For live display, the host delivers changed JPEGs from the device-specific `sim-video` sender included in the companion archive. Once orientation is established, both Live and Interact can repaint while the host checks the next coordinate reference. Input uses separately measured logical dimensions. With a 30 Hz UIKit animation on the iOS 18.6 simulator, Chromium displayed 29.3 distinct frames per second in Live. Across eight large screen changes after idle, the median application-draw-to-display delay was 31 ms. Hosts without the sender fall back to periodic screenshots. [Live frame implementation and limits](../../packages/core/src/ios-simulator-video.md)

A UIKit test app drew a timestamp and checksum at 30 Hz. In an 8.5-second portrait run on an iPhone 16 simulator, Chromium read 249 distinct timestamps from the visible session panel (29.3 fps). The median time from the app drawing a frame to the browser sampling it was 49 ms, with a 95th percentile of 66 ms.

The ordinary session composer owns pending comments and handles delivery, queueing, and retries. The inbox records the submitted review when it delivers the message. The session database retains comments, replies, revisions, and bounded screenshot evidence. Updates check the expected revision. Deleting the session removes its review data.

Each objective criterion needs a fresh runtime observation under a comparable screen configuration. Orientation, appearance and Dynamic Type are compared when recorded. After an agent attempts a source correction, verification also requires the original and rebuilt app to report distinct build IDs. Active previews and SDKs unable to establish their preview state prevent automatic verification. Approval belongs to the developer. Correction attempts retain their strategies and outcomes, with a default limit of five per comment.

## Capability boundaries

- An uninstrumented app exposes the accessibility tree and screen. UIKit internals, arbitrary SwiftUI state, unregistered modifier values and source lines without supporting evidence remain unavailable.
- UIKit supplies active installed constraints. A retained inactive constraint is inspectable when the app explicitly registered it. Constraint descriptions can include framework-generated items without an app declaration. Layout ambiguity is a runtime observation. A runtime diagnostic is needed to identify an unsatisfiable layout.
- Resolved colors, fonts, insets, intrinsic sizing, scroll state and stack layout come from supported UIKit getters on identified views. Asset catalog names and nonuniform attributed-text styles may be unavailable. A geometric rectangle describes the screen-aligned bounds of a transformed view.
- Basic input requires compatible simulator automation on the serving Mac. Capabilities are device- and tool-dependent. Physical devices and an arbitrary remote macOS control channel are outside this integration. A Linux or Windows client can use the GUI of an authorized OpenCode server running on macOS.
- Runtime previews apply only to declared writable fields. A reset, app relaunch or a fresh verification distinguishes a temporary experiment from a change built into the app. Subjective visual changes require developer judgement. [UIKit view geometry and appearance](https://developer.apple.com/documentation/uikit/uiview)
