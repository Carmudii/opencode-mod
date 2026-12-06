# OpenCodeInspector

Add this directory as a local Swift package and link the OpenCodeInspector product to your iOS app. Its API is available in DEBUG builds for the iOS Simulator. Guard imports and call sites with `#if DEBUG && targetEnvironment(simulator)`.

Apply `.inspectorSource("checkout.submit")` to a SwiftUI view to register the call site's file ID, line and accessibility identifier. Use a distinctive identifier for each logical element. The modifier inserts a noninteractive background marker and sets the view's accessibility identifier.

Call `try OpenCodeInspector.export(windows: [window])` on the main actor from an explicit debug action after presenting the UI. Each call atomically replaces the app's own `Library/Caches/OpenCodeInspector/v1.json`. The SDK has no network transport, startup hook or polling timer.

## Snapshot v1

The JSON object contains `schemaVersion` (1), `bundleId`, `capturedAt` (ISO 8601) and `nodes` in preorder. Each node contains its UIKit `className`, optional accessibility `identifier`, `frame` in screen points (x, y, width, height), installed Auto Layout `constraints` as diagnostic description strings, and a numeric `path`. The first path component indexes the supplied window array. Each subsequent component indexes UIKit subviews. Paths are local to the snapshot. SwiftUI marker nodes also carry `source` with `identifier`, `file` and `line`. SwiftUI registration covers annotated call sites only.

## Inspect your app

[Set up OpenCodeInspector for an iOS app](SETUP.md)

Choose a booted device in the iOS Simulator panel and open **Inspect**. In 2D, Inspect shows the screenshot and XCTest accessibility tree first. If the foreground app provides a compatible native view capture, Inspect automatically switches the tree to UIKit classes and keeps the screenshot visible. The hierarchy source identifies which tree you are viewing. Live can use a JPEG and matching UIKit geometry from the same presentation frame. Rebuild and reinstall the Debug app with the updated SDK and evidence manifest, then relaunch with hierarchy inspection enabled. Apps without support and scenes that cannot be captured safely use the accessibility tree. The serving Mac needs full Xcode and an installed simulator runtime. OpenCode builds its bundled XCTest runner on first use.

In **Capture** or **Live**, select an element to see its width and height in iOS points. Select a container to see the measured insets and gaps between its visible children. Hover another element to compare their edges. On a touchscreen, use **Compare distances** and tap the second element. Place the pointer over the simulator and pinch with two fingers on a trackpad to zoom around that point. You can also use Ctrl + mouse wheel or the zoom buttons. Drag the zoomed inspection image to pan. Measurements stay in iOS points at every zoom level. In **Interact**, use the zoom and Pan buttons to adjust the viewer manually.

To comment in **Live**, select the element and open **Add review comment**. The editor keeps a preview of that selection while the simulator continues updating behind it. You can type immediately. Once Inspect verifies the target, you can save or send the comment. The comment refers to the selected element even if another screen appears while you type. Use the ordinary chat **Send** to share the comment and its captured context. When the editor shows a preview, an image-capable model receives that same crop alongside your note. In Live mode the crop stays tied to the frame you selected.

Open your app's workspace in OpenCode. In the iOS Simulator panel, open **Tools → Project and build** and choose **Discover projects and simulators**. Select your Xcode project or workspace, app scheme and simulator. For a registered scheme, **Build with Inspector SDK** controls Build, Install and Relaunch. Leave it unchecked to build the plain app, or check it for an instrumented build. The checkbox starts unchecked when the host profile sets `sdk: false`, and checked when it sets `sdk: true` or omits the field. The `ios_project` agent tool uses the same default and accepts an explicit `inspect: true` or `inspect: false` for each action. For an unregistered app that integrates the SDK itself, select **Enable inspector on relaunch** to request export when launching.

When the inspector is enabled for Relaunch, OpenCode passes `--export-inspector` to the app. In your guarded Debug simulator code, check `ProcessInfo.processInfo.arguments.contains("--export-inspector")` after presenting the window and start the refresh listener described below.

## Structured graph and build evidence

Graph version 2 adds fields to the v1 file. When a window is supplied, top-level screen width and height use the first window’s screen coordinate space in points. The optional `screen.interfaceOrientation` comes from that window’s scene. Missing scenes and unknown orientations omit the field. The same window’s trait collection supplies optional `contentSizeCategory` (raw UIKit value) and `userInterfaceStyle` (light or dark). Unspecified traits are omitted. Each node has a process-local UUID `instanceId` that follows the UIKit object across captures. Two instances created by one factory have distinct IDs and can share source evidence. Paths, UUIDs and constraint IDs should be rematched after relaunch. A node's `layoutConstraints` describe constraints installed on that node. First and second item IDs reference views or layout guides. The second item is absent for dimension constants. Each edge carries real UIKit attributes, relation, priority, multiplier, constant and activation state. Each guide’s `frame` uses its owning view’s coordinates. Its `screenFrame` and each node’s `safeAreaFrame` are axis-aligned bounding rectangles in screen points, converted by UIKit from local coordinates. The node safe area uses bounds and safe-area insets so inspecting a view does not create a layout guide. View transforms are included. Every node reports the observed effective layout direction as `properties.layoutDirection` (`ltr` or `rtl`). View bounds are local, center is in superview coordinates, and frame uses screen coordinates. Appearance includes alpha, hidden state and the resolved background RGBA when convertible.

Use `OpenCodeInspector.register(view, .creation, name)`, `.property` or `.constraint` at a declaration to record provenance. For a constraint supply `constraint:` to associate its graph ID. For a SwiftUI modifier attach `.inspectorSource(identifier, modifier: name)` on the same source line as the modifier or pass an explicit file and line. The modifier records a marker in the rendered hierarchy. Bindings record declarations supplied by the app; they do not infer ownership from UIKit internals.

For verified bindings, package `InspectorEvidence.json` in the main app bundle during the build. Use the exact compiler inputs. Use `Tools/package_evidence.py` with the module name and annotated compiler input paths. The manifest has `build.id` (a fresh build identifier) and `entries` with the compiler file ID, inclusive 1-based `startLine` and `endLine`, `fileSHA256` of the raw input bytes, `evidence` of the selected UTF-8 lines normalized to LF and joined without a final newline, and lowercase hex SHA256 `fingerprint` of that evidence. The SDK joins explicit registrations to matching file IDs and line ranges. Missing manifest entries yield no binding. Consumers must independently verify the evidence against the workspace.

A local debug control can call `let undo = OpenCodeInspector.preview(widthConstraint, constant: 110)`, lay out the view, then call `undo()` and lay it out again. The returned closure is single-use and restores the previous value only while the preview value is still present. It changes a live constraint in the app process.

For UIControl nodes, `properties` includes enabled, highlighted and selected state, plus the current title for a UIButton.

## Opt-in fresh captures

Create and retain `try InspectorRefresh(windows:onError:)` on the main actor to enable on-demand refresh while the app is running. The windows closure supplies the current windows. Starting a session writes an initial capture with `refresh.sessionId`. A local reader can atomically replace `request.json` next to `v1.json` with a JSON object containing integer `version: 1`, the current `sessionId`, and a fresh UUID `nonce`. Serialize requests per app. Accept only a snapshot with the matching session, nonce and expected build. Compare UUID values case-insensitively. On timeout, report that a fresh measurement is unavailable. A suspended app may only handle the request when it resumes.

The SDK listens for directory changes. Wrong-session requests and repeated notifications for the last accepted nonce cause no hierarchy traversal. Call `stop()` or release the handle to stop serving requests. A new listener creates a new session. The refresh file supports capture only. To allow short-lived local preview requests, explicitly initialize the listener with `enablePreview: true` and a packaged build manifest. The root `previewEnabled` flag reports whether that session accepts preview requests. Root `previewActive` also covers outstanding SDK preview handles on captured views and constraints. Undo or re-capture after an automatic rollback before treating a measurement as durable.

## Inspect the native view hierarchy

To enable the view debugger, pass `enableViewHierarchy: true` when creating the Debug simulator app's `InspectorRefresh` listener and package the build evidence described below. Supply the app windows you intend to inspect, including the key window. The SDK advertises the capability in `refresh.viewHierarchy`. Each capture requires a fresh, single-use ticket for the active app, installed build and runtime session.

The capture walks UIKit views in the foreground key window's scene, including fully occluded and hidden views. The path starts with the index in the supplied window array and continues with indices in `subviews`. Instance IDs match registrations in the same process. Each quad contains the view's four bounds corners converted to screen points, in top-left, top-right, bottom-right, bottom-left order. The coordinates describe UIKit's model geometry at capture time. The export also records local bounds, sibling index, layer z-position, window level for window roots, alpha and clipping. `hidden` is the view's own flag. `effectivelyHidden` includes a hidden or fully transparent ancestor. Sibling occlusion still permits inspection.

Isolated PNGs use the view's own Core Animation backing. A supported leaf includes its drawing sublayers. A plain container with separable child-view layers can contribute its own backing pixels, background and border. Complex compositions, secure fields, GPU-backed surfaces and hidden views can have geometry with a texture-unavailable reason. The capture reads the live views without removing, hiding or reparenting them. SwiftUI content follows the UIKit hosting hierarchy the app exposes.

The SDK walks the view tree once on the main actor. Hidden, zero-size and fully covered views retain their instance ID, parent, sibling position and measured geometry. Current hosts assemble the complete capture from immutable pages sealed by SHA-256 digests in the ticket receipt. Each page holds up to 128 views and 2 MiB. A capture can contain 65,536 views, paths of 4,096 components, 1,024 pages and 64 MiB of encoded page data. A capture that exceeds a resource limit or loses its foreground scene returns an error. Older inline hosts and SDKs retain their 512-view and 64-level protocol and report skipped branches through `truncated` and `omittedSubtrees`.

Opening **3D** from a UIKit hierarchy requests isolated textures for the app you are inspecting. For an accessibility hierarchy, 3D distributes the visible screenshot across the measured elements. A foreground picker keeps the pixels it covers. Fully obscured content has no screenshot pixels to display when you rotate the scene.

At most 64 texture attempts use 256 pixels per axis and 1 MiB of aggregate PNG data. After that budget is exhausted, the SDK continues collecting views and marks their textures unavailable. Metadata-only requests skip rasterization.

Each native row represents a concrete UIKit view. SwiftUI hosting views and explicitly registered marker views participate through UIKit. SwiftUI’s public subview collections provide proxies within a participating container. Standalone Core Animation sublayers form their own tree and can supply pixels to a view’s texture. Xcode can save and reopen its debugger’s own `.viewhierarchy` snapshot using **File → Export View Hierarchy**. [UIKit subviews](https://developer.apple.com/documentation/uikit/uiview/subviews) · [SwiftUI subview collections](https://developer.apple.com/documentation/swiftui/subviewscollection) · [Core Animation sublayers](https://developer.apple.com/documentation/quartzcore/calayer/sublayers) · [Xcode view hierarchy exports](https://developer.apple.com/documentation/xcode-release-notes/xcode-12-release-notes/)

## Install evidence packaging in an Xcode app target

1. Add this directory as a local package and link its library to the iOS application target. In this example the package is at `$(SRCROOT)/Vendor/ios-inspector`. Use your actual checkout path.
2. Mark each declaration you want to share with a trailing `// inspector-evidence`. For an inclusive multiline range, mark the first and last lines with `// inspector-evidence-begin` and `// inspector-evidence-end`, then pass the corresponding `line` and `endLine` to the UIKit registration. The manifest contains the selected source text and each selected file's whole-file hash.
3. Add a **Run Script** build phase after **Copy Bundle Resources** on the app target. Use `/bin/bash "$SCRIPT_INPUT_FILE_0"` as the script. Disable **Based on dependency analysis** to issue a new build ID whenever the phase runs. Keep the phase enabled for all configurations so excluded builds can clear stale evidence.
4. Set the phase **Input Files**, in order, to `$(SRCROOT)/Vendor/ios-inspector/Tools/package_xcode.sh`, `$(SRCROOT)/Vendor/ios-inspector/Tools/package_evidence.py`, then one entry per annotated Swift source in the app target. Declare the **Output File** as `$(TARGET_BUILD_DIR)/$(UNLOCALIZED_RESOURCES_FOLDER_PATH)/InspectorEvidence.json`. Use individual input entries for this phase.
5. Build with the DEBUG Swift compilation condition for an iOS Simulator destination. Inspect the built app for the manifest and explicitly enable capture in the running app. The phase takes file IDs from the target's `PRODUCT_MODULE_NAME` and Swift filenames. Its supported scope is one Swift module per app manifest with compiler-default file IDs. For other build systems, call `python3 Tools/package_evidence.py --module MyApp --output "$app/InspectorEvidence.json" FileA.swift FileB.swift` before signing the development app.

To remove inspection, stop and release the refresh handle, remove guarded registrations, previews and exports, then remove the build phase, package product and dependency. Clean the app target's build products and rebuild. To clear existing sandbox evidence, delete the specific app's `Library/Caches/OpenCodeInspector` directory while its listener is stopped. Reinstalling over an existing app may preserve its data.

## Source declarations, usage sites and property previews

A reusable factory can accept `file: String = #fileID, line: Int = #line` and forward those values to `register(view, .usage, "button", file: file, line: line)`. Register `.creation` separately at the shared initializer. For a reusable SwiftUI component, pass an `InspectorUsage("ReviewButton")` from the caller. In the component body attach `.inspectorSource(id, modifier: "ReviewButton", kind: .creation, usage: usage)` at its creation line. Both bindings belong to the same marker.

The optional `inspectorPadding`, `inspectorFontSize` and `inspectorFrame` wrappers call the standard explicit-length padding, system font and fixed-frame modifiers. They attach a noninteractive background marker without replacing the content’s accessibility identifier. Its `properties` contains the actual finite arguments in points under `modifier:padding`, `modifier:fontSize`, `modifier:frameWidth` and `modifier:frameHeight` as applicable. Each property has a matching modifier binding at the wrapper call site. `source.valueOrigin` is `appliedConfiguration`. These values describe inputs to SwiftUI. The marker rectangle separately records the resulting layout. Plain `inspectorSource` markers retain source-only provenance. Preview a writable UIKit property locally with `let undo = OpenCodeInspector.preview(button, property: \.isEnabled, value: false)`. Calls to `undo()` restore the prior value only if the preview value is still present.

When all supplied compiler inputs resolve to one readable Git worktree, the packager records its full HEAD as optional `build.gitRevision`. Source hashes still identify the actual input bytes, including uncommitted edits. Mixed worktrees, unavailable Git metadata and non-Git sources omit the revision.

## Live inspection frames

A Debug Simulator app that enables `enableViewHierarchy` and packages a build ID advertises
`refresh.inspectionFrame` in `view-scene-info.json`. A local reader renews
`inspection-lease.json` with version 1, the discovery session UUID, bundle ID, build ID
and an absolute Unix expiry up to five seconds ahead. While the foreground scene is
eligible, a common-mode display link targets 30 Hz by default. To target 60 Hz
in a specific Debug app, pass `inspectionFrameRate: .fps60` after
`enableViewHierarchy: true` in its `InspectorRefresh` initializer and rebuild.
`refresh.inspectionFrameTargetFPS` reports the requested cadence. Achieved frame
rate depends on the display and the cost of capturing and delivering each sample. The producer atomically
replaces `inspection-latest.json` with one sequence-numbered JPEG and its UIKit layer
rows from the same presentation-tree sample. A busy encoder skips ticks. Readers
should validate session, build, timestamp and sequence before enabling hit testing.
OpenCode streams the newest available packets to the Live viewer over server-sent
events. The JPEG uses at most one pixel per screen point and at most 960 pixels on
its longer side. Achievable display rate depends on app rendering, encoding,
transport and browser decoding.

The image covers the app window in logical screen coordinates. A row’s instance ID
identifies the UIKit object for its lifetime. Table and collection cells can reuse that
object for another item; resolve the row’s path and semantics again for each frame.
Clipping follows the ancestor chain. A clipped circular corner contributes a convex
screen-space `clip` polygon with up to 64 vertices and at most 0.25 pt of inward
approximation. For UIKit’s continuous corners, the SDK measures a bounded mask
rendered by Core Animation and caches its interior polygon. The thin antialiased
boundary is excluded from that selection. Partial corner masks (whose simulator compositor output can differ from
Core Animation’s offscreen rendering), unsupported masks or conflicting
same-depth sublayer order withdraw the frame; ordinary rounded decoration without clipping stays eligible. The producer withdraws the packet
when the lease expires, the app deactivates or the scene cannot be represented.
Multiple visible windows, secure fields, unsupported layer renderers, complex view
transforms and oversized scenes fall back to ordinary inspection. Each packet contains
at most 2,048 UIKit views, up to 64 levels deep, and at most 4 MiB of JSON.
