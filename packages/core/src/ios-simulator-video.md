# Native simulator preview on macOS

The frame service uses the installed Xcode's `xcrun simctl` for calibrated frames. Live preview and `mode: "passive"` use OpenCode's built-in MJPEG sender. Passive responses omit logical dimensions, including responses from the still-image fallback. Request a fresh calibrated frame or hierarchy snapshot before mapping coordinates.

On first use, OpenCode compiles the embedded `ios-simulator-video-native.m` with the selected Xcode's macOS Clang. It caches the host executable by source hash and architecture under `~/Library/Caches/OpenCode/simulator-video/`. Each sender opens the exact UDID's integrated display in the default CoreSimulator device set. It samples the display's IOSurface, applies the reported UI orientation and encodes JPEGs with Core Image. This works with Simulator.app closed. CoreSimulator's display interface is private to Xcode. The calibrated still path remains available if the sender cannot compile or open that interface.

An absolute `OPENCODE_IOS_SIM_VIDEO` selects a custom executable. Overrides retain the existing `stream --set <device-set> --udid <udid> --fps 30 --scale 0.4 --encoding mjpeg -` arguments and write concatenated JPEGs to stdout.

Tested with Xcode 27.0 (27A266a) and the iOS 18.6 simulator. Each warm sender targets one booted UDID in the current user's default device set, at 30 fps and 40% scale. The default frame path checks dimensions and visual similarity against a recent oriented still in all four orientations. Missing, stale, ambiguous or mismatched evidence falls back to a still. Uniform or rapidly changing screens can therefore run at screenshot speed on this path.

A passive frame may include the capture time and full pixel dimensions of the oriented screenshot used to validate it. The client can reuse its independent measurement of logical points while that reference is fresh. When a transient frame fails the orientation check, the service starts a screenshot and keeps checking new native frames against the last valid reference. The first confirmed result reaches the viewport. An expired reference requires a new screenshot.

Up to four senders may run per service process. Requests sample the latest JPEG. Unused senders close after 4.5 seconds. Explicit rotation and lifecycle shutdown invalidate the selected sender. A failed helper uses the still path during cooldown.

The panel uses `liveFrame` while visible. A client sends its last cursor to wait for a changed JPEG. After 1.5 seconds of inactivity it receives a heartbeat and can resume waiting without decoding another image.

- **Inspect → Live** requests `visualOnly`. After the host establishes the native orientation and dimensions, it delivers new display frames as they arrive and rechecks orientation in the background. These frames carry no coordinate reference. **Capture** obtains a new screen and hierarchy for inspection.
- **Interact** requests `responsive`. Once the stream owns the display, input confirmation can acquire an independent calibrated still while the cursor keeps delivering new pixels. The client checks its measured logical dimensions and the pixels around the gesture. If the renderer is decoding the following packet, the client can compare the target with that packet when both share a fresh host reference and pointer orientation token.

When the latest responsive packet lacks a reference, Interact can compare it with the last host-verified native packet from the same device, activation and capture revision. Both packets must be within one second, have matching dimensions and share the current pointer geometry. The host orientation reference must still be within its four-second lease. Before sending input, the client checks the touched neighborhood against the original press, the decoded display and the latest live packet, then rechecks the evidence and geometry.

Calibrated and fallback JPEGs use the integrated display’s real black hardware mask. On the iPhone 16 simulator, an unmasked `simctl` screenshot temporarily removes the Dynamic Island from the concurrent video stream as well. A fresh native packet verified against the completed measurement can supply the displayed picture. When the sender is unavailable or orientation needs verification, the official still supplies the displayed pixels. On this device that still also masks the outer corners.

A change in native dimensions or expiration of the orientation measurement requires reacquisition. An external 180° rotation can briefly produce transitional display pixels at the old dimensions. The native pointer also checks the device orientation recorded at calibration.
