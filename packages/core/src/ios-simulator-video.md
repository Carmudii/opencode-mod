# Optional simulator preview on macOS

The frame service uses the installed Xcode's `xcrun simctl` for calibrated frames. A caller may request `mode: "passive"` to use the optional native MJPEG sender. Passive responses omit logical dimensions, including responses from the still-image fallback. Request a fresh calibrated frame or hierarchy snapshot before mapping coordinates. The preview cannot measure browser paint latency or establish hit targets.

The tested sender is Meta idb **v1.7.8** for Apple Silicon. Extract the complete release archive into `~/.local/share/opencode/ios-simulator/idb/`, preserving the executable bits and bundled resources. The resulting `sim-video` and `idb_companion` are siblings. The frame service spawns only `sim-video`; it needs neither the Python idb client nor a separately running companion. An absolute `OPENCODE_IOS_SIM_VIDEO` overrides the executable location. Installation is optional and manual. [Upstream release archive](https://github.com/meta/idb/releases/download/v1.7.8/idb-companion.macos-arm64.tar.gz)

| Artifact | SHA-256 |
| --- | --- |
| Release archive | `44369a2df0b62e3a1764de61bd09280999c7e9b27ea8f20bff1ea3a9db0302a2` |
| Tested sim-video | `cbac2e24c8bce18aab0ab21f85e9300e13d5862300eaaf88ec499ccfb2e9dccd` |

Tested with Xcode 27.0 (27A266a) and the iOS 18.6 simulator. Each warm sender targets one booted UDID in the current user's default device set, at 30 fps and 40% scale. The default frame path checks dimensions and visual similarity against a recent oriented still in all four orientations. Missing, stale, ambiguous or mismatched evidence falls back to a still. Uniform or rapidly changing screens can therefore run at screenshot speed on this path.

A passive frame may include the capture time and full pixel dimensions of the oriented screenshot used to validate it. The client can reuse its independent measurement of logical points while that reference is fresh. When a transient frame fails the orientation check, the service starts a screenshot and keeps checking new native frames against the last valid reference. The first confirmed result reaches the viewport. An expired reference requires a new screenshot.

Up to four senders may run per service process. Requests sample the latest JPEG. Unused senders close after 4.5 seconds. Explicit rotation and lifecycle shutdown invalidate the selected sender. A failed helper uses the still path during cooldown.

The panel uses `liveFrame` while visible. A client sends its last cursor to wait for a changed JPEG. After 1.5 seconds of inactivity it receives a heartbeat and can resume waiting without decoding another image.

- **Inspect → Live** requests `visualOnly`. After the host establishes the native orientation and dimensions, it delivers new display frames as they arrive and rechecks orientation in the background. These frames carry no coordinate reference. **Capture** obtains a new screen and hierarchy for inspection.
- **Interact** requests `responsive`. The screen can repaint immediately while the host acquires a new reference for input. A frame can carry that reference once its content passes the orientation check. The client checks its calibrated logical dimensions and the pixels around a gesture before dispatching it.

A change in native dimensions or expiration of the orientation measurement requires reacquisition. An external 180° rotation can briefly produce transitional display pixels at the old dimensions. The native pointer also checks the device orientation recorded at calibration.
